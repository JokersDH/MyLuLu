import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { MemoryStore } from '../src/memory/store.js'
import { ConversationContextStore } from '../src/runtime/conversation-context.js'
import { Scheduler } from '../src/schedules/scheduler.js'
import { ScheduleStore } from '../src/schedules/store.js'
import { ToolActionLedger, type ToolActionResult } from '../src/tools/action-ledger.js'
import type { IntentReviewRequest } from '../src/tools/intent-reviewer.js'
import { CoordinatorToolRuntime } from '../src/tools/runtime.js'
import type { WorkerRequest, WorkerTask } from '../src/workers/types.js'

const FIXED_NOW = new Date('2026-12-29T00:00:00.000Z')

async function withTemp(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mylulu-p0-'))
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
    return task(`new-task-${this.starts.length}`, request.instruction)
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

async function setup(
  directory: string,
  reviewer: (request: IntentReviewRequest) => Promise<{ allow: boolean; clarify?: string; reason?: string }>,
) {
  const workers = new StubWorkers([
    task('task-a', '代码检查'),
    task('task-b', '补测试'),
  ])
  const memory = new MemoryStore(directory)
  await memory.initialize()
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
    ledger: new ToolActionLedger(path.join(directory, 'tool-actions.json')),
    intentReviewer: reviewer,
    now: () => FIXED_NOW,
  })
  await runtime.start()
  return { runtime, workers, memory, context, scheduler }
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
      body: JSON.stringify({ tool, args, callId: 'call_p0' }),
    })
    return (await response.json()) as ToolActionResult
  } finally {
    turn.close()
  }
}

test('P0 a rejected stop proposal leaves task/project/skill context unchanged and ambiguous stop asks first', async () => {
  await withTemp(async (directory) => {
    const requests: IntentReviewRequest[] = []
    const { runtime, workers, context } = await setup(directory, async (request) => {
      requests.push(request)
      if (request.userText.includes('停止了吗')) {
        return { allow: false, clarify: '你是在询问任务状态，不会停止任何任务。' }
      }
      return { allow: true }
    })
    try {
      await context.update('oc_private', {
        lastTaskId: 'task-a',
        lastProject: 'demo',
        lastSkill: 'code-review',
      })
      const rejected = await callTool(runtime, '任务已经停止了吗？', 'worker_stop', {
        taskId: 'task-b',
      })
      assert.equal(rejected.ok, false)
      assert.equal(workers.stops.length, 0)
      const afterReject = await context.get('oc_private')
      assert.equal(afterReject.lastTaskId, 'task-a')
      assert.equal(afterReject.lastProject, 'demo')
      assert.equal(afterReject.lastSkill, 'code-review')
      assert.equal(afterReject.pendingAction, undefined)
      assert.equal(afterReject.candidates, undefined)
      assert.equal(requests.length, 1)
      assert.equal(requests[0]?.context?.lastTaskId, 'task-a')
      assert.equal(requests[0]?.context?.pendingAction ?? null, null)

      // Even if the model guesses task-b, a generic ambiguous stop must ask.
      const ambiguous = await callTool(runtime, '停一下任务', 'worker_stop', {
        taskId: 'task-b',
      })
      assert.equal(ambiguous.ok, false)
      assert.equal(ambiguous.clarify, true)
      assert.equal(workers.stops.length, 0)
      assert.deepEqual(
        (ambiguous.candidates as Array<{ id: string }>).map((item) => item.id),
        ['task-a', 'task-b'],
      )
      const pending = await context.get('oc_private')
      assert.equal(pending.lastTaskId, 'task-a')
      assert.equal(pending.lastProject, 'demo')
      assert.equal(pending.lastSkill, 'code-review')
      assert.equal(pending.pendingAction?.action, 'worker_stop')

      const chosen = await callTool(runtime, '第二个', 'worker_stop')
      assert.equal(chosen.ok, true)
      assert.equal(chosen.taskId, 'task-b')
      assert.deepEqual(workers.stops, ['task-b'])
      assert.equal(workers.tasks.get('task-a')?.status, 'running')
      const afterStop = await context.get('oc_private')
      assert.equal(afterStop.lastTaskId, 'task-b')
      assert.equal(afterStop.lastProject, 'demo')
      assert.equal(afterStop.lastSkill, 'code-review')
      assert.equal(afterStop.pendingAction, undefined)
    } finally {
      await runtime.close()
    }
  })
})

test('P0 a model-guessed task id cannot become the user selection when the target is ambiguous', async () => {
  await withTemp(async (directory) => {
    const { runtime, workers, context } = await setup(directory, async () => ({ allow: true }))
    try {
      await context.update('oc_private', { lastProject: 'demo', lastSkill: 'code-review' })
      const guessed = await callTool(runtime, '停一下任务', 'worker_stop', {
        taskId: 'task-b',
      })
      assert.equal(guessed.ok, false)
      assert.equal(guessed.clarify, true)
      assert.equal(workers.stops.length, 0)
      const after = await context.get('oc_private')
      assert.equal(after.lastTaskId, undefined)
      assert.equal(after.lastProject, 'demo')
      assert.equal(after.lastSkill, 'code-review')

      // Explicitly naming the task is enough, and only that task stops.
      const explicit = await callTool(runtime, '停掉 task-a', 'worker_stop', {
        taskId: 'task-a',
      })
      assert.equal(explicit.ok, true)
      assert.equal(explicit.taskId, 'task-a')
      assert.deepEqual(workers.stops, ['task-a'])
      assert.equal(workers.tasks.get('task-b')?.status, 'running')
    } finally {
      await runtime.close()
    }
  })
})

test('P0 rejected memory/project/schedule operations do not update any conversation references', async () => {
  await withTemp(async (directory) => {
    const { runtime, context, memory, scheduler, workers } = await setup(
      directory,
      async () => ({ allow: false, clarify: '需要用户再次明确确认。' }),
    )
    try {
      await memory.remember('合成偏好：先给结论')
      const schedule = await scheduler.create({
        chatId: 'oc_private',
        backend: 'dsh',
        timezone: 'Asia/Shanghai',
        catchUp: false,
        timing: { kind: 'daily', localTime: '09:00' },
        instruction: '每日检查项目',
      })
      await context.update('oc_private', {
        lastTaskId: 'task-a',
        lastProject: 'demo',
        lastSkill: 'code-review',
        lastMemoryContent: '合成偏好：先给结论',
        candidates: [{ kind: 'memory', id: '合成偏好：先给结论', label: '合成偏好：先给结论' }],
        pendingAction: {
          kind: 'memory_select',
          action: 'memory_forget',
          candidateIds: ['合成偏好：先给结论'],
          createdAt: FIXED_NOW.toISOString(),
        },
      })
      const before = await context.get('oc_private')

      const forget = await callTool(runtime, '把刚才那条忘了', 'memory_forget', {
        content: '合成偏好：先给结论',
      })
      assert.equal(forget.ok, false)
      assert.deepEqual(await memory.list(), ['合成偏好：先给结论'])
      assert.deepEqual(await context.get('oc_private'), before)

      const project = await callTool(
        runtime,
        '把 demo 登记为 demo2，别名叫演示二，默认用 DSH',
        'project_manage',
        {
          action: 'add',
          name: 'demo2',
          path: directory,
          alias: '演示二',
          backend: 'dsh',
        },
      )
      assert.equal(project.ok, false)
      assert.deepEqual(await context.get('oc_private'), before)

      const deleted = await callTool(runtime, '取消每日检查项目的提醒', 'schedule_delete', {
        query: '每日检查项目',
      })
      assert.equal(deleted.ok, false)
      assert.equal((await scheduler.list('oc_private')).some((item) => item.id === schedule.id), true)
      assert.deepEqual(await context.get('oc_private'), before)
      assert.equal(workers.stops.length, 0)
    } finally {
      await runtime.close()
      await scheduler.stop()
    }
  })
})
