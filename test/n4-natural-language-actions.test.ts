import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

import { MemoryStore } from '../src/memory/store.js'
import { ProjectStore } from '../src/projects/registry.js'
import { ConversationContextStore } from '../src/runtime/conversation-context.js'
import { BusinessOperations } from '../src/runtime/operations.js'
import { Scheduler } from '../src/schedules/scheduler.js'
import { ScheduleStore } from '../src/schedules/store.js'
import { SkillStore } from '../src/skills/store.js'
import { ActionGuard } from '../src/tools/action-guard.js'
import { ToolActionLedger, type ToolActionResult } from '../src/tools/action-ledger.js'
import { CoordinatorToolRuntime } from '../src/tools/runtime.js'
import { createDshHandler } from '../src/runtime/bot.js'
import { ConversationQueue } from '../src/runtime/conversation-queue.js'
import type { SendText } from '../src/channels/feishu.js'
import type { WorkerRequest, WorkerTask } from '../src/workers/types.js'

const execFileAsync = promisify(execFile)
const BUNDLED = fileURLToPath(new URL('../../resources/skills', import.meta.url))
const FIXED_NOW = new Date('2026-12-29T00:00:00.000Z')

async function withTemp(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mylulu-n4-'))
  try {
    await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function initRepo(directory: string): Promise<string> {
  await mkdir(directory, { recursive: true })
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'MyLuLu Test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'MyLuLu Test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
    GIT_TERMINAL_PROMPT: '0',
  }
  await writeFile(path.join(directory, 'README.md'), 'base\n', 'utf8')
  await execFileAsync('git', ['init', '-q', directory], { env })
  await execFileAsync('git', ['-C', directory, 'add', 'README.md'], { env })
  await execFileAsync('git', ['-C', directory, 'commit', '-q', '-m', 'base'], { env })
  const { stdout } = await execFileAsync('git', ['-C', directory, 'rev-parse', 'HEAD'], { env })
  return stdout.trim()
}

class StubWorkers {
  readonly tasks = new Map<string, WorkerTask>()
  readonly stops: string[] = []

  constructor() {
    this.tasks.set('task-a', {
      id: 'task-a',
      chatId: 'oc_private',
      projectPath: '/repo',
      worktreePath: '/worktrees/task-a',
      instruction: '补测试',
      backend: 'codex',
      status: 'running',
      createdAt: FIXED_NOW.toISOString(),
    })
  }

  async start(request: WorkerRequest): Promise<WorkerTask> {
    const id = `task-new-${this.tasks.size}`
    const task: WorkerTask = {
      id,
      chatId: request.chatId,
      projectPath: request.projectPath,
      worktreePath: `/worktrees/${id}`,
      instruction: request.instruction,
      backend: request.backend ?? 'codex',
      status: 'running',
      createdAt: FIXED_NOW.toISOString(),
      ...(request.sourceMessageId ? { sourceMessageId: request.sourceMessageId } : {}),
    }
    this.tasks.set(id, task)
    return { ...task }
  }

  async list() {
    return [...this.tasks.values()].map((task) => ({ ...task }))
  }
  async get(id: string) {
    const task = this.tasks.get(id)
    return task ? { ...task } : undefined
  }
  async stop(id: string) {
    const task = this.tasks.get(id)
    if (!task) return undefined
    if (task.status === 'running') {
      this.stops.push(id)
      task.status = 'stopped'
    }
    return { ...task }
  }
}

async function setup(directory: string) {
  const rawRepo = path.join(directory, 'demo')
  await initRepo(rawRepo)
  const repo = await realpath(rawRepo)
  const workers = new StubWorkers()
  const memory = new MemoryStore(directory)
  await memory.initialize()
  const projects = new ProjectStore(path.join(directory, 'projects.json'))
  const skills = new SkillStore(path.join(directory, 'skills'))
  await skills.ensureBundled(BUNDLED)
  const context = new ConversationContextStore(path.join(directory, 'contexts.json'))
  const sessions = new Map<string, string>([['oc_private', 'session-old']])
  const sessionStore = {
    async get(key: string) {
      return sessions.get(key)
    },
    async set(key: string, value: string) {
      sessions.set(key, value)
    },
    async clear(key: string) {
      sessions.delete(key)
    },
  }
  const scheduler = new Scheduler({
    store: new ScheduleStore(path.join(directory, 'schedules.json')),
    executor: async () => ({ status: 'completed', result: 'ok', alreadySent: false }),
    defaultTimezone: 'Asia/Shanghai',
    now: () => FIXED_NOW,
  })
  const ledger = new ToolActionLedger(path.join(directory, 'tool-actions.json'))
  const guard = new ActionGuard(ledger)
  const operations = new BusinessOperations({
    workers,
    schedules: scheduler,
    projects,
    skills,
    context,
    sessions: sessionStore,
    ledger,
    actionGuard: guard,
    logger: { warn: () => {}, error: () => {} },
  })
  const runtime = new CoordinatorToolRuntime({
    workers,
    schedules: scheduler,
    memory,
    timezone: 'Asia/Shanghai',
    context,
    ledger,
    actionGuard: guard,
    operations,
    projects,
    skills,
    now: () => FIXED_NOW,
  })
  await runtime.start()
  return { runtime, workers, memory, projects, skills, context, sessions, sessionStore, scheduler, repo, ledger, guard, operations }
}

async function callTool(
  runtime: CoordinatorToolRuntime,
  userText: string,
  tool: string,
  args: Record<string, unknown> = {},
  sourceMessageId = `om_${Math.random()}`,
): Promise<ToolActionResult> {
  const turn = runtime.beginTurn(
    { chatId: 'oc_private', chatType: 'p2p', sourceMessageId },
    userText,
  )
  try {
    const response = await fetch(turn.env.MYLULU_TOOL_URL ?? '', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${turn.env.MYLULU_TOOL_TOKEN}`,
      },
      body: JSON.stringify({ tool, args, callId: 'call_n4' }),
    })
    return (await response.json()) as ToolActionResult
  } finally {
    turn.close()
  }
}

test('N4 natural-language memory save/read/forget works without commands', async () => {
  await withTemp(async (directory) => {
    const setupResult = await setup(directory)
    try {
      const saved = await callTool(
        setupResult.runtime,
        '以后回答先给结论，帮我记住',
        'memory_write',
        { content: '以后回答先给结论' },
      )
      assert.equal(saved.ok, true)
      const memoryRead = await callTool(
        setupResult.runtime,
        '你记了哪些偏好',
        'memory_read',
        {},
      )
      assert.equal(memoryRead.ok, true)
      assert.match(String(memoryRead.reply), /先给结论/)

      const forgotten = await callTool(
        setupResult.runtime,
        '把刚才那条忘了',
        'memory_forget',
        {},
      )
      assert.equal(forgotten.ok, true)
      assert.equal(forgotten.forgotten, '以后回答先给结论')
      const memoryText = await readFile(path.join(directory, 'MEMORY.md'), 'utf8')
      assert.doesNotMatch(memoryText, /先给结论/)
    } finally {
      await setupResult.runtime.close()
      await setupResult.scheduler.stop()
    }
  })
})

test('N4 natural-language project registration, alias, show, default backend and removal reuse ProjectStore', async () => {
  await withTemp(async (directory) => {
    const setupResult = await setup(directory)
    try {
      const added = await callTool(
        setupResult.runtime,
        '把这个目录登记成 demo，别名叫演示项目，默认用 DSH',
        'project_manage',
        { action: 'add', name: 'demo', path: setupResult.repo, backend: 'dsh' },
      )
      assert.equal(added.ok, true)
      const aliased = await callTool(
        setupResult.runtime,
        '给 demo 加个别名叫演示项目',
        'project_manage',
        { action: 'alias', name: 'demo', alias: '演示项目' },
      )
      assert.equal(aliased.ok, true)
      const listed = await callTool(
        setupResult.runtime,
        '我登记过哪些项目',
        'project_manage',
        { action: 'list' },
      )
      assert.equal(listed.ok, true)
      assert.equal(listed.count, 1)
      const shown = await callTool(
        setupResult.runtime,
        '演示项目默认用谁',
        'project_manage',
        { action: 'show', name: '演示项目' },
      )
      assert.equal(shown.ok, true)
      assert.equal((shown.project as { defaultBackend: string }).defaultBackend, 'dsh')
      const changed = await callTool(
        setupResult.runtime,
        '把演示项目默认后端换成 Codex',
        'project_manage',
        { action: 'set', name: '演示项目', backend: 'codex' },
      )
      assert.equal(changed.ok, true)
      const removed = await callTool(
        setupResult.runtime,
        '取消登记 demo',
        'project_manage',
        { action: 'remove', name: 'demo' },
      )
      assert.equal(removed.ok, true)
      assert.equal(await readFile(path.join(setupResult.repo, 'README.md'), 'utf8'), 'base\n')
      assert.equal((await setupResult.projects.list()).length, 0)
    } finally {
      await setupResult.runtime.close()
      await setupResult.scheduler.stop()
    }
  })
})

test('N4 natural-language schedule list/delete and skill list use candidate context', async () => {
  await withTemp(async (directory) => {
    const setupResult = await setup(directory)
    try {
      const first = await callTool(
        setupResult.runtime,
        '每天九点提醒我写日报',
        'schedule_create',
        { kind: 'daily', localTime: '09:00', instruction: '写日报' },
      )
      assert.equal(first.ok, true)
      const second = await callTool(
        setupResult.runtime,
        '每天十点提醒我检查构建',
        'schedule_create',
        { kind: 'daily', localTime: '10:00', instruction: '检查构建' },
      )
      assert.equal(second.ok, true)
      const listed = await callTool(setupResult.runtime, '我有哪些提醒', 'schedule_list', {})
      assert.equal(listed.ok, true)
      assert.equal(listed.count, 2)
      const candidates = (await setupResult.context.get('oc_private')).candidates ?? []
      assert.equal(candidates.filter((item) => item.kind === 'schedule').length, 2)

      const removed = await callTool(
        setupResult.runtime,
        '取消每天写日报的提醒',
        'schedule_delete',
        { query: '写日报' },
      )
      assert.equal(removed.ok, true)
      assert.equal((await setupResult.scheduler.list()).length, 1)
      assert.match((await setupResult.scheduler.list())[0]?.instruction ?? '', /检查构建/)

      const skills = await callTool(
        setupResult.runtime,
        '你会哪些技能',
        'skill_list',
        {},
      )
      assert.equal(skills.ok, true)
      assert.match(JSON.stringify(skills.skills), /daily-report/)
      assert.match(JSON.stringify(skills.skills), /project-analysis/)
      const skillCandidates = (await setupResult.context.get('oc_private')).candidates ?? []
      assert.ok(skillCandidates.some((item) => item.kind === 'skill' && item.id === 'daily-report'))
    } finally {
      await setupResult.runtime.close()
      await setupResult.scheduler.stop()
    }
  })
})

test('N4 natural-language new conversation clears session/references but keeps tasks, projects and memory', async () => {
  await withTemp(async (directory) => {
    const setupResult = await setup(directory)
    try {
      await setupResult.projects.add({ name: 'demo', path: setupResult.repo, defaultBackend: 'dsh' })
      await setupResult.memory.remember('保留这条记忆')
      await setupResult.context.update('oc_private', {
        lastTaskId: 'task-a',
        lastProject: 'demo',
        candidates: [{ kind: 'task', id: 'task-a', label: '补测试' }],
        pendingAction: { kind: 'task_select', action: 'worker_stop', candidateIds: ['task-a'] },
      })
      const reset = await callTool(
        setupResult.runtime,
        '我们开个新对话吧',
        'session_reset',
        {},
      )
      assert.equal(reset.ok, true)
      assert.equal(reset.message, '已开启新对话')
      assert.equal(setupResult.sessions.has('oc_private'), false)
      const after = await setupResult.context.get('oc_private')
      assert.equal(after.lastTaskId, undefined)
      assert.equal(after.candidates, undefined)
      assert.equal(after.pendingAction, undefined)
      assert.equal(setupResult.workers.tasks.get('task-a')?.status, 'running')
      assert.equal((await setupResult.projects.get('demo'))?.name, 'demo')
      assert.match((await setupResult.memory.loadContext()).memory, /保留这条记忆/)
    } finally {
      await setupResult.runtime.close()
      await setupResult.scheduler.stop()
    }
  })
})


test('N4 recent attachment follows a natural-language delegation once and is cleared', async () => {
  await withTemp(async (directory) => {
    const setupResult = await setup(directory)
    const replies: string[] = []
    const sendText: SendText = async (_chatId, text) => {
      replies.push(text)
    }
    const handler = createDshHandler({
      ask: async () => ({ text: '已读取附件需求', sessionId: 'session-attach' }),
      sessions: {
        async get() { return undefined },
        async set() {},
        async clear() {},
      },
      memory: setupResult.memory,
      workers: setupResult.workers,
      toolRuntime: setupResult.runtime,
      conversationContext: setupResult.context,
      operations: undefined as never,
      conversationQueue: new ConversationQueue(),
    })
    try {
      await handler(
        {
          chatId: 'oc_private',
          messageId: 'om_n4_attachment',
          text: '这是需求说明，请先阅读',
          attachments: [
            {
              kind: 'file',
              path: '/tmp/mylulu-n4-inbox/spec.md',
              fileName: 'spec.md',
              size: 42,
            },
          ],
        },
        sendText,
      )
      assert.equal(replies.at(-1), '已读取附件需求')
      const references = await setupResult.context.get('oc_private')
      assert.equal(references.recentAttachments?.[0]?.path, '/tmp/mylulu-n4-inbox/spec.md')

      const started = await callTool(
        setupResult.runtime,
        '按刚才那份需求给演示项目写测试',
        'worker_start',
        { project: setupResult.repo, instruction: '按刚才那份需求写测试' },
        'om_n4_followup',
      )
      assert.equal(started.ok, true, JSON.stringify(started))
      assert.match(
        setupResult.workers.tasks.get(String(started.taskId))?.instruction ?? '',
        /\/tmp\/mylulu-n4-inbox\/spec\.md/,
      )
      assert.equal((await setupResult.context.get('oc_private')).recentAttachments, undefined)

      const next = await callTool(
        setupResult.runtime,
        '再补一个独立测试',
        'worker_start',
        { project: setupResult.repo, instruction: '再补一个独立测试' },
        'om_n4_followup_2',
      )
      assert.equal(next.ok, true)
      assert.doesNotMatch(
        setupResult.workers.tasks.get(String(next.taskId))?.instruction ?? '',
        /mylulu-n4-inbox\/spec\.md/,
      )
    } finally {
      await setupResult.runtime.close()
      await setupResult.scheduler.stop()
    }
  })
})


test('N4 natural-language reset through the handler does not rewrite the old session mapping', async () => {
  await withTemp(async (directory) => {
    const setupResult = await setup(directory)
    try {
      await setupResult.sessionStore.set('oc_private', 'session-old')
      const ask = async (
        _prompt: string,
        _sessionId?: string,
        callOptions?: { env?: Record<string, string | undefined> },
      ) => {
        const response = await fetch(callOptions?.env?.MYLULU_TOOL_URL ?? '', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${callOptions?.env?.MYLULU_TOOL_TOKEN}`,
          },
          body: JSON.stringify({
            tool: 'session_reset',
            args: {},
            callId: 'call_n4_reset',
          }),
        })
        const result = (await response.json()) as { ok?: boolean }
        assert.equal(result.ok, true)
        return { text: '好，咱重新开始。', sessionId: 'session-old' }
      }
      const handler = createDshHandler({
        ask,
        sessions: setupResult.sessionStore,
        memory: setupResult.memory,
        workers: setupResult.workers,
        conversationQueue: new ConversationQueue(),
        conversationContext: setupResult.context,
        projects: setupResult.projects,
        skills: setupResult.skills,
        operations: setupResult.operations,
        actionLedger: setupResult.ledger,
        actionGuard: setupResult.guard,
        toolRuntime: setupResult.runtime,
      })
      const replies: string[] = []
      await handler(
        { chatId: 'oc_private', messageId: 'om_n4_reset_handler', text: '咱翻篇重新开始吧' },
        async (_chatId, text) => {
          replies.push(text)
        },
      )
      assert.match(replies.at(-1) ?? '', /重新开始/)
      assert.equal(await setupResult.sessionStore.get('oc_private'), undefined)
      const references = await setupResult.context.get('oc_private')
      assert.equal(references.referencesCleared, true)
      assert.equal(references.lastTaskId, undefined)
      assert.equal(setupResult.workers.tasks.get('task-a')?.status, 'running')
    } finally {
      await setupResult.runtime.close()
      await setupResult.scheduler.stop()
    }
  })
})
