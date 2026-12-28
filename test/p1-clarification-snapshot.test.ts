import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

import { MemoryStore } from '../src/memory/store.js'
import { ProjectStore } from '../src/projects/registry.js'
import { ConversationContextStore } from '../src/runtime/conversation-context.js'
import { Scheduler } from '../src/schedules/scheduler.js'
import { ScheduleStore } from '../src/schedules/store.js'
import { ToolActionLedger, type ToolActionResult } from '../src/tools/action-ledger.js'
import type { IntentReviewRequest } from '../src/tools/intent-reviewer.js'
import { CoordinatorToolRuntime } from '../src/tools/runtime.js'
import type { WorkerRequest, WorkerTask } from '../src/workers/types.js'

const execFileAsync = promisify(execFile)
const FIXED_NOW = new Date('2026-12-29T00:00:00.000Z')
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'MyLuLu Test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'MyLuLu Test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
  GIT_TERMINAL_PROMPT: '0',
}

async function withTemp(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mylulu-p1-'))
  try {
    await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

function task(id: string, instruction: string, status: WorkerTask['status'] = 'running'): WorkerTask {
  return {
    id,
    chatId: 'oc_private',
    projectPath: '/repo',
    worktreePath: `/worktrees/${id}`,
    instruction,
    backend: 'codex',
    status,
    createdAt: FIXED_NOW.toISOString(),
  }
}

class StubWorkers {
  readonly starts: WorkerRequest[] = []
  readonly stops: string[] = []
  readonly tasks = new Map<string, WorkerTask>()

  constructor(seed: WorkerTask[]) {
    for (const item of seed) this.tasks.set(item.id, { ...item })
  }

  async start(request: WorkerRequest): Promise<WorkerTask> {
    this.starts.push(request)
    const created = task(`new-task-${this.starts.length}`, request.instruction)
    this.tasks.set(created.id, created)
    return { ...created }
  }

  async list(chatId?: string): Promise<WorkerTask[]> {
    return [...this.tasks.values()]
      .filter((item) => chatId === undefined || item.chatId === chatId)
      .map((item) => ({ ...item }))
  }

  async get(id: string): Promise<WorkerTask | undefined> {
    const item = this.tasks.get(id)
    return item ? { ...item } : undefined
  }

  async stop(id: string): Promise<WorkerTask | undefined> {
    const item = this.tasks.get(id)
    if (!item) return undefined
    if (item.status === 'running' || item.status === 'starting') {
      this.stops.push(id)
      item.status = 'stopped'
      item.finishedAt = FIXED_NOW.toISOString()
    }
    return { ...item }
  }
}

type Reviewer = (request: IntentReviewRequest) => Promise<{ allow: boolean; clarify?: string; reason?: string }>

async function setup(
  directory: string,
  makeReviewer: (context: ConversationContextStore) => Reviewer,
) {
  const workers = new StubWorkers([
    task('task-a', '代码检查'),
    task('task-b', '补测试'),
  ])
  const memory = new MemoryStore(directory)
  await memory.initialize()
  const projects = new ProjectStore(path.join(directory, 'projects.json'))
  const context = new ConversationContextStore(path.join(directory, 'contexts.json'))
  const scheduler = new Scheduler({
    store: new ScheduleStore(path.join(directory, 'schedules.json')),
    executor: async () => ({ status: 'completed', result: 'ok', alreadySent: false }),
    defaultTimezone: 'Asia/Shanghai',
    now: () => FIXED_NOW,
  })
  const runtime = new CoordinatorToolRuntime({
    workers,
    schedules: scheduler,
    memory,
    timezone: 'Asia/Shanghai',
    context,
    projects,
    ledger: new ToolActionLedger(path.join(directory, 'tool-actions.json')),
    intentReviewer: makeReviewer(context),
    now: () => FIXED_NOW,
  })
  await runtime.start()
  return { runtime, workers, memory, projects, context, scheduler }
}

async function callTool(
  runtime: CoordinatorToolRuntime,
  userText: string,
  tool: string,
  args: Record<string, unknown> = {},
): Promise<ToolActionResult> {
  const turn = runtime.beginTurn(
    { chatId: 'oc_private', chatType: 'p2p', sourceMessageId: `om_${Math.random()}` },
    userText,
  )
  try {
    const response = await fetch(turn.env.MYLULU_TOOL_URL ?? '', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${turn.env.MYLULU_TOOL_TOKEN}`,
      },
      body: JSON.stringify({ tool, args, callId: 'call_p1' }),
    })
    return (await response.json()) as ToolActionResult
  } finally {
    turn.close()
  }
}

async function initRepo(directory: string): Promise<string> {
  await mkdir(directory, { recursive: true })
  await writeFile(path.join(directory, 'README.md'), 'base\n', 'utf8')
  await execFileAsync('git', ['init', '-q', directory], { env: GIT_ENV })
  await execFileAsync('git', ['-C', directory, 'add', 'README.md'], { env: GIT_ENV })
  await execFileAsync('git', ['-C', directory, 'commit', '-q', '-m', 'base'], { env: GIT_ENV })
  return await realpath(directory)
}

test('P1 reviewer receives the pre-resolution snapshot with pending action, candidates, selection and original intent', async () => {
  await withTemp(async (directory) => {
    const observed: Array<{ request: IntentReviewRequest; live: Awaited<ReturnType<ConversationContextStore['get']>> }> = []
    const setupResult = await setup(directory, (context) => async (request) => {
      observed.push({ request, live: await context.get('oc_private') })
      return { allow: true }
    })
    try {
      const first = await callTool(setupResult.runtime, '帮我停一下任务', 'worker_stop')
      assert.equal(first.ok, false)
      assert.equal(first.clarify, true)
      assert.deepEqual(
        (first.candidates as Array<{ id: string }>).map((item) => item.id),
        ['task-a', 'task-b'],
      )
      const pending = await setupResult.context.get('oc_private')
      assert.equal(pending.pendingAction?.action, 'worker_stop')
      assert.equal(pending.candidates?.length, 2)

      const chosen = await callTool(setupResult.runtime, '第二个', 'worker_stop')
      assert.equal(chosen.ok, true)
      assert.equal(chosen.taskId, 'task-b')
      assert.deepEqual(setupResult.workers.stops, ['task-b'])
      assert.equal(setupResult.workers.tasks.get('task-a')?.status, 'running')

      const last = observed.at(-1)
      assert.ok(last)
      assert.equal(last.request.userText, '第二个')
      assert.equal(last.request.context?.pendingAction && (last.request.context.pendingAction as { action?: string }).action, 'worker_stop')
      assert.equal(last.request.context?.pendingOperation, 'worker_stop')
      assert.deepEqual(
        (last.request.context?.candidates as Array<{ id: string }>).map((item) => item.id),
        ['task-a', 'task-b'],
      )
      const selection = last.request.context?.selection as
        | { status?: string; candidate?: { id?: string } }
        | undefined
      assert.equal(selection?.status, 'selected')
      assert.equal(selection?.candidate?.id, 'task-b')
      // The stored pending action must still exist while the reviewer runs.
      assert.equal(last.live.pendingAction?.action, 'worker_stop')
      assert.deepEqual(last.live.candidates?.map((item) => item.id), ['task-a', 'task-b'])

      const after = await setupResult.context.get('oc_private')
      assert.equal(after.pendingAction, undefined)
      assert.equal(after.lastTaskId, 'task-b')
    } finally {
      await setupResult.runtime.close()
    }
  })
})

test('P1 a rejected clarification selection keeps pending candidates and last reference intact', async () => {
  await withTemp(async (directory) => {
    const setupResult = await setup(directory, () => async (request) => {
      if (request.userText === '第二个') {
        return { allow: false, clarify: '请确认是否真的要停止补测试任务。' }
      }
      return { allow: true }
    })
    try {
      await setupResult.context.update('oc_private', { lastTaskId: 'task-a' })
      const asked = await callTool(setupResult.runtime, '停一下', 'worker_stop')
      assert.equal(asked.clarify, true)
      const before = await setupResult.context.get('oc_private')
      assert.equal(before.pendingAction?.action, 'worker_stop')

      const rejected = await callTool(setupResult.runtime, '第二个', 'worker_stop')
      assert.equal(rejected.ok, false)
      assert.match(String(rejected.error), /确认/)
      assert.equal(setupResult.workers.stops.length, 0)
      const after = await setupResult.context.get('oc_private')
      assert.deepEqual(after, before)
      assert.equal(after.lastTaskId, 'task-a')
    } finally {
      await setupResult.runtime.close()
    }
  })
})

test('P1 query candidates are not treated as stop requests, while explicit stop wording can use the list', async () => {
  await withTemp(async (directory) => {
    const setupResult = await setup(directory, () => async () => ({ allow: true }))
    try {
      await setupResult.context.update('oc_private', {
        lastTaskId: 'task-a',
        candidates: [
          { kind: 'task', id: 'task-a', label: '代码检查', detail: 'codex · running', status: 'running' },
          { kind: 'task', id: 'task-b', label: '补测试', detail: 'codex · running', status: 'running' },
        ],
        pendingAction: {
          kind: 'task_select',
          action: 'worker_status',
          candidateIds: ['task-a', 'task-b'],
          createdAt: FIXED_NOW.toISOString(),
        },
      })
      const before = await setupResult.context.get('oc_private')

      const wrongStop = await callTool(setupResult.runtime, '第二个', 'worker_stop')
      assert.equal(wrongStop.ok, false)
      assert.equal(wrongStop.clarify, true)
      assert.equal(setupResult.workers.stops.length, 0)
      const afterWrong = await setupResult.context.get('oc_private')
      assert.deepEqual(afterWrong, before)

      const query = await callTool(setupResult.runtime, '第二个', 'worker_status')
      assert.equal(query.ok, true)
      assert.equal((query.task as { id: string }).id, 'task-b')
      assert.equal(setupResult.workers.stops.length, 0)
      const afterQuery = await setupResult.context.get('oc_private')
      assert.equal(afterQuery.pendingAction, undefined)
      assert.equal(afterQuery.lastTaskId, 'task-b')
      assert.deepEqual(afterQuery.candidates?.map((item) => item.id), ['task-a', 'task-b'])

      // Explicit stop wording after the query may use the still-visible list.
      const explicitStop = await callTool(setupResult.runtime, '停掉第二个', 'worker_stop')
      assert.equal(explicitStop.ok, true)
      assert.equal(explicitStop.taskId, 'task-b')
      assert.deepEqual(setupResult.workers.stops, ['task-b'])
      assert.equal(setupResult.workers.tasks.get('task-a')?.status, 'running')
      const afterStop = await setupResult.context.get('oc_private')
      assert.equal(afterStop.pendingAction, undefined)
      assert.equal(afterStop.lastTaskId, 'task-b')
    } finally {
      await setupResult.runtime.close()
    }
  })
})

test('P1 memory query candidates require explicit forget wording and successful deletion clears stale memory reference', async () => {
  await withTemp(async (directory) => {
    const setupResult = await setup(directory, () => async () => ({ allow: true }))
    try {
      await setupResult.memory.remember('pref one')
      await callTool(setupResult.runtime, '记住 pref two，以后先给结论', 'memory_write', {
        content: 'pref two',
      })
      assert.equal((await setupResult.context.get('oc_private')).lastMemoryContent, 'pref two')
      await callTool(setupResult.runtime, '我记过哪些偏好', 'memory_read')
      const listed = await setupResult.context.get('oc_private')
      assert.deepEqual(listed.candidates?.map((item) => item.id), ['pref one', 'pref two'])

      const bare = await callTool(setupResult.runtime, '第二个', 'memory_forget')
      assert.equal(bare.ok, false)
      assert.equal(bare.clarify, true)
      assert.deepEqual(await setupResult.memory.list(), ['pref one', 'pref two'])
      const afterBare = await setupResult.context.get('oc_private')
      assert.equal(afterBare.pendingAction, undefined)

      const explicit = await callTool(setupResult.runtime, '忘掉第二个', 'memory_forget')
      assert.equal(explicit.ok, true)
      assert.equal(explicit.forgotten, 'pref two')
      assert.deepEqual(await setupResult.memory.list(), ['pref one'])
      const afterForget = await setupResult.context.get('oc_private')
      assert.equal(afterForget.lastMemoryContent, undefined)
      assert.equal(afterForget.pendingAction, undefined)
    } finally {
      await setupResult.runtime.close()
    }
  })
})

test('P1 schedule and project candidates stay action-bound and pending state survives a rejected operation', async () => {
  await withTemp(async (directory) => {
    const repoA = await initRepo(path.join(directory, 'repo-a'))
    const repoB = await initRepo(path.join(directory, 'repo-b'))
    const setupResult = await setup(directory, () => async (request) => {
      if (request.userText.includes('第二条提醒') && request.action === 'schedule_delete') {
        return { allow: false, clarify: '请确认是否取消第二个提醒。' }
      }
      return { allow: true }
    })
    try {
      await setupResult.scheduler.create({
        chatId: 'oc_private',
        backend: 'dsh',
        timezone: 'Asia/Shanghai',
        catchUp: false,
        timing: { kind: 'daily', localTime: '09:00' },
        instruction: '写日报',
      })
      await setupResult.scheduler.create({
        chatId: 'oc_private',
        backend: 'dsh',
        timezone: 'Asia/Shanghai',
        catchUp: false,
        timing: { kind: 'daily', localTime: '10:00' },
        instruction: '检查构建',
      })
      await callTool(setupResult.runtime, '我有哪些提醒', 'schedule_list')
      const listedSchedules = await setupResult.context.get('oc_private')
      assert.deepEqual(
        listedSchedules.candidates?.filter((item) => item.kind === 'schedule').map((item) => item.label),
        ['写日报', '检查构建'],
      )

      const bareScheduleDelete = await callTool(
        setupResult.runtime,
        '第二个',
        'schedule_delete',
      )
      assert.equal(bareScheduleDelete.ok, false)
      assert.equal(bareScheduleDelete.clarify, true)
      assert.equal((await setupResult.scheduler.list('oc_private')).length, 2)

      const rejectedScheduleDelete = await callTool(
        setupResult.runtime,
        '取消第二条提醒',
        'schedule_delete',
      )
      assert.equal(rejectedScheduleDelete.ok, false)
      assert.equal((await setupResult.scheduler.list('oc_private')).length, 2)
      const afterReject = await setupResult.context.get('oc_private')
      assert.deepEqual(afterReject.candidates?.map((item) => item.label), ['写日报', '检查构建'])

      const explicitScheduleDelete = await callTool(
        setupResult.runtime,
        '取消第二个提醒',
        'schedule_delete',
      )
      assert.equal(explicitScheduleDelete.ok, true)
      const remainingSchedules = await setupResult.scheduler.list('oc_private')
      assert.equal(remainingSchedules.length, 1)
      assert.match(remainingSchedules[0]?.instruction ?? '', /写日报/)

      await setupResult.projects.add({ name: 'demo', path: repoA, aliases: ['演示项目'] })
      await setupResult.projects.add({ name: 'other', path: repoB })
      await callTool(setupResult.runtime, '我登记过哪些项目', 'project_manage', {
        action: 'list',
      })
      const projectCandidates = await setupResult.context.get('oc_private')
      assert.deepEqual(
        projectCandidates.candidates?.filter((item) => item.kind === 'project').map((item) => item.id),
        ['demo', 'other'],
      )

      const shown = await callTool(setupResult.runtime, '第二个', 'project_manage', {
        action: 'show',
      })
      assert.equal(shown.ok, true)
      assert.equal((shown.project as { name: string }).name, 'other')
      assert.equal((await setupResult.context.get('oc_private')).lastProject, 'other')

      const bareRemove = await callTool(setupResult.runtime, '第二个', 'project_manage', {
        action: 'remove',
      })
      assert.equal(bareRemove.ok, false)
      assert.equal(bareRemove.clarify, true)
      assert.equal((await setupResult.projects.list()).length, 2)
      assert.equal((await setupResult.context.get('oc_private')).lastProject, 'other')

      const explicitRemove = await callTool(
        setupResult.runtime,
        '移除第二个项目',
        'project_manage',
        { action: 'remove' },
      )
      assert.equal(explicitRemove.ok, true)
      const remainingProjects = await setupResult.projects.list()
      assert.deepEqual(remainingProjects.map((item) => item.name), ['demo'])
      assert.equal((await setupResult.context.get('oc_private')).lastProject, undefined)
    } finally {
      await setupResult.runtime.close()
      await setupResult.scheduler.stop()
    }
  })
})

test('P1 expired pending selections are cleared before target resolution', async () => {
  await withTemp(async (directory) => {
    const setupResult = await setup(directory, () => async () => ({
      allow: false,
      clarify: '没有可继续的待选择操作。',
    }))
    try {
      await setupResult.context.update('oc_private', {
        lastTaskId: 'task-a',
        candidates: [
          { kind: 'task', id: 'task-a', label: '代码检查', detail: 'codex · running', status: 'running' },
          { kind: 'task', id: 'task-b', label: '补测试', detail: 'codex · running', status: 'running' },
        ],
        pendingAction: {
          kind: 'task_select',
          action: 'worker_stop',
          candidateIds: ['task-a', 'task-b'],
          createdAt: new Date(FIXED_NOW.getTime() - 11 * 60 * 1000).toISOString(),
        },
      })
      const out = await callTool(setupResult.runtime, '第二个', 'worker_stop')
      assert.equal(out.ok, false)
      assert.equal(setupResult.workers.stops.length, 0)
      const after = await setupResult.context.get('oc_private')
      assert.equal(after.pendingAction, undefined)
      assert.equal(after.candidates, undefined)
      assert.equal(after.lastTaskId, 'task-a')
    } finally {
      await setupResult.runtime.close()
    }
  })
})


test('P1 a pending stop selection is not consumed by a status query, and explicit stop wording still works', async () => {
  await withTemp(async (directory) => {
    const setupResult = await setup(directory, () => async () => ({ allow: true }))
    try {
      const asked = await callTool(setupResult.runtime, '帮我停一下任务', 'worker_stop')
      assert.equal(asked.clarify, true)
      const before = await setupResult.context.get('oc_private')
      assert.equal(before.pendingAction?.action, 'worker_stop')

      const query = await callTool(setupResult.runtime, '第二个', 'worker_status')
      assert.equal(query.ok, false)
      assert.equal(query.clarify, true)
      assert.equal(setupResult.workers.stops.length, 0)
      const afterQuery = await setupResult.context.get('oc_private')
      assert.deepEqual(afterQuery, before)

      const stop = await callTool(setupResult.runtime, '停掉第二个', 'worker_stop')
      assert.equal(stop.ok, true)
      assert.equal(stop.taskId, 'task-b')
      assert.deepEqual(setupResult.workers.stops, ['task-b'])
      const afterStop = await setupResult.context.get('oc_private')
      assert.equal(afterStop.pendingAction, undefined)
      assert.equal(afterStop.lastTaskId, 'task-b')
    } finally {
      await setupResult.runtime.close()
    }
  })
})

test('P1 "最后一个" and "补测试那个" use the displayed order even after a new task is inserted', async () => {
  await withTemp(async (directory) => {
    const setupResult = await setup(directory, () => async () => ({ allow: true }))
    try {
      const asked = await callTool(setupResult.runtime, '停一下', 'worker_stop')
      assert.equal(asked.clarify, true)
      await setupResult.workers.start({
        chatId: 'oc_private',
        projectPath: '/repo',
        instruction: '新增的第三个任务',
      })
      const last = await callTool(setupResult.runtime, '最后一个', 'worker_stop')
      assert.equal(last.ok, true)
      assert.equal(last.taskId, 'task-b')
      assert.deepEqual(setupResult.workers.stops, ['task-b'])
      assert.equal(setupResult.workers.tasks.get('task-a')?.status, 'running')
      assert.equal(setupResult.workers.tasks.get('new-task-1')?.status, 'running')
    } finally {
      await setupResult.runtime.close()
    }
  })

  await withTemp(async (directory) => {
    const setupResult = await setup(directory, () => async () => ({ allow: true }))
    try {
      const asked = await callTool(setupResult.runtime, '停一下', 'worker_stop')
      assert.equal(asked.clarify, true)
      await setupResult.workers.start({
        chatId: 'oc_private',
        projectPath: '/repo',
        instruction: '新增的第三个任务',
      })
      const label = await callTool(setupResult.runtime, '补测试那个', 'worker_stop')
      assert.equal(label.ok, true)
      assert.equal(label.taskId, 'task-b')
      assert.deepEqual(setupResult.workers.stops, ['task-b'])
      assert.equal(setupResult.workers.tasks.get('task-a')?.status, 'running')
      assert.equal(setupResult.workers.tasks.get('new-task-1')?.status, 'running')
    } finally {
      await setupResult.runtime.close()
    }
  })
})
