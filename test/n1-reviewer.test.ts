import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { MemoryStore } from '../src/memory/store.js'
import { ConversationContextStore } from '../src/runtime/conversation-context.js'
import { Scheduler } from '../src/schedules/scheduler.js'
import { ScheduleStore } from '../src/schedules/store.js'
import { ToolActionLedger, type ToolActionResult } from '../src/tools/action-ledger.js'
import {
  createDshIntentReviewer,
  type IntentReviewRequest,
} from '../src/tools/intent-reviewer.js'
import { CoordinatorToolRuntime } from '../src/tools/runtime.js'
import type { WorkerRequest, WorkerTask } from '../src/workers/types.js'

const FIXED_NOW = new Date('2026-12-29T00:00:00.000Z')

async function withTemp(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mylulu-n1-review-'))
  try {
    await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

class StubWorkers {
  readonly starts: WorkerRequest[] = []
  readonly tasks = new Map<string, WorkerTask>()

  constructor() {
    this.tasks.set('task-check', {
      id: 'task-check',
      chatId: 'oc_private',
      projectPath: '/repo',
      worktreePath: '/worktrees/task-check',
      instruction: '代码检查',
      backend: 'codex',
      status: 'running',
      createdAt: FIXED_NOW.toISOString(),
    })
  }

  async start(request: WorkerRequest): Promise<WorkerTask> {
    this.starts.push(request)
    const id = `new-task-${this.starts.length}`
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

  async list(): Promise<WorkerTask[]> {
    return [...this.tasks.values()].map((task) => ({ ...task }))
  }

  async get(id: string): Promise<WorkerTask | undefined> {
    const task = this.tasks.get(id)
    return task ? { ...task } : undefined
  }

  async stop(): Promise<WorkerTask | undefined> {
    throw new Error('reviewer test must not stop a worker')
  }
}

async function setup(
  directory: string,
  reviewer: (request: IntentReviewRequest) => Promise<{ allow: boolean; clarify?: string; reason?: string }>,
) {
  const workers = new StubWorkers()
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
  return { runtime, workers, memory, scheduler }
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
      body: JSON.stringify({ tool, args, callId: 'call_review' }),
    })
    return (await response.json()) as ToolActionResult
  } finally {
    turn.close()
  }
}

test('N1 reviewer can reject or clarify mutations and is not called for read-only tools', async () => {
  await withTemp(async (directory) => {
    const requests: IntentReviewRequest[] = []
    const { runtime, workers, memory, scheduler } = await setup(directory, async (request) => {
      requests.push(request)
      return { allow: false, clarify: '请确认是否真的要执行这个操作？' }
    })
    try {
      const start = await callTool(runtime, '给 demo 补一个测试', 'worker_start', {
        project: '/repo',
        instruction: '补一个测试',
      })
      assert.equal(start.ok, false)
      assert.equal(start.clarify, true)
      assert.match(String(start.error), /请确认/)
      assert.equal(workers.starts.length, 0)

      const remember = await callTool(runtime, '记住我喜欢先看结论', 'memory_write', {
        content: '我喜欢先看结论',
      })
      assert.equal(remember.ok, false)
      assert.equal(remember.clarify, true)
      assert.doesNotMatch(await readFile(path.join(directory, 'MEMORY.md'), 'utf8'), /先看结论/)

      const schedule = await callTool(runtime, '每天九点提醒我喝水', 'schedule_create', {
        kind: 'daily',
        localTime: '09:00',
        instruction: '喝水',
      })
      assert.equal(schedule.ok, false)
      assert.equal(schedule.clarify, true)
      assert.equal((await scheduler.list()).length, 0)

      assert.deepEqual(
        requests.map((request) => request.action),
        ['worker_start', 'memory_write', 'schedule_create'],
      )
      assert.equal(requests[0]?.userText, '给 demo 补一个测试')
      assert.equal(requests[0]?.target?.projectPath, '/repo')
      assert.equal(requests[1]?.target?.content, '我喜欢先看结论')

      const before = requests.length
      const status = await callTool(
        runtime,
        'task-check 现在什么状态？',
        'worker_status',
        { taskId: 'task-check' },
      )
      assert.equal(status.ok, true)
      const listed = await callTool(runtime, '我让你记过什么', 'memory_read')
      assert.equal(listed.ok, true)
      assert.equal(requests.length, before)
    } finally {
      await runtime.close()
    }
  })
})

test('N1 reviewer failure fails closed and never executes the proposed side effect', async () => {
  await withTemp(async (directory) => {
    const { runtime, workers, memory, scheduler } = await setup(directory, async () => {
      throw new Error('review backend unavailable')
    })
    try {
      const start = await callTool(runtime, '给 demo 补一个测试', 'worker_start', {
        project: '/repo',
        instruction: '补一个测试',
      })
      assert.equal(start.ok, false)
      assert.match(String(start.error), /暂时无法复核操作意图/)
      assert.equal(workers.starts.length, 0)

      const remember = await callTool(runtime, '记住我喜欢先看结论', 'memory_write', {
        content: '我喜欢先看结论',
      })
      assert.equal(remember.ok, false)
      assert.match(String(remember.error), /暂时无法复核操作意图/)
      assert.doesNotMatch(await readFile(path.join(directory, 'MEMORY.md'), 'utf8'), /先看结论/)
      assert.equal((await memory.list()).length, 0)

      const schedule = await callTool(runtime, '每天九点提醒我喝水', 'schedule_create', {
        kind: 'daily',
        localTime: '09:00',
        instruction: '喝水',
      })
      assert.equal(schedule.ok, false)
      assert.match(String(schedule.error), /暂时无法复核操作意图/)
      assert.equal((await scheduler.list()).length, 0)
      assert.equal((await memory.list()).length, 0)
    } finally {
      await runtime.close()
    }
  })
})

test('N1 plain DSH reviewer parses JSON, fenced JSON and rejects malformed output', async () => {
  const prompts: string[] = []
  const reviewer = createDshIntentReviewer(async (prompt) => {
    prompts.push(prompt)
    return { text: '```json\n{"allow": false, "reason": "这是询问", "clarify": "需要启动吗？"}\n```', sessionId: 'plain' }
  })
  const result = await reviewer({
    action: 'worker_start',
    userText: '补测试是什么意思？',
    args: { project: '/repo', instruction: '补测试' },
    target: { projectPath: '/repo' },
  })
  assert.equal(result.allow, false)
  assert.equal(result.reason, '这是询问')
  assert.equal(result.clarify, '需要启动吗？')
  assert.match(prompts[0] ?? '', /补测试是什么意思/)
  assert.match(prompts[0] ?? '', /"action":"worker_start"/)

  const allowed = createDshIntentReviewer(async () => ({
    text: '{"allow": true}',
    sessionId: 'plain',
  }))
  assert.equal(
    (await allowed({ action: 'memory_write', userText: '记住结论', args: { content: '结论' } })).allow,
    true,
  )

  const invalid = createDshIntentReviewer(async () => ({
    text: 'not json at all',
    sessionId: 'plain',
  }))
  await assert.rejects(
    () => invalid({ action: 'memory_write', userText: '记住结论', args: {} }),
    /invalid JSON/,
  )

  const missingAllow = createDshIntentReviewer(async () => ({
    text: '{"reason":"no boolean"}',
    sessionId: 'plain',
  }))
  await assert.rejects(
    () => missingAllow({ action: 'memory_write', userText: '记住结论', args: {} }),
    /omitted allow/,
  )
})


test('N1 reviewer is the semantic gate for natural synonyms beyond the local keyword policy', async () => {
  await withTemp(async (directory) => {
    const requests: IntentReviewRequest[] = []
    const { runtime, workers, memory } = await setup(directory, async (request) => {
      requests.push(request)
      return { allow: true }
    })
    try {
      const started = await callTool(
        runtime,
        '把 /repo 的登录逻辑修一下，别碰别的文件',
        'worker_start',
        { project: '/repo', instruction: '修一下登录逻辑' },
      )
      assert.equal(started.ok, true)
      assert.equal(workers.starts.length, 1)
      assert.match(workers.starts[0]?.instruction ?? '', /别碰别的文件/)

      const remember = await callTool(
        runtime,
        '这个习惯记在脑子里，以后先给结论',
        'memory_write',
        { content: '以后回答先给结论' },
      )
      assert.equal(remember.ok, true)
      assert.deepEqual(await memory.list(), ['以后回答先给结论'])

      const forgot = await callTool(runtime, '把刚才那条抹掉吧', 'memory_forget')
      assert.equal(forgot.ok, true)
      assert.deepEqual(await memory.list(), [])

      assert.deepEqual(
        requests.map((request) => request.action),
        ['worker_start', 'memory_write', 'memory_forget'],
      )
      assert.equal(requests[0]?.userText, '把 /repo 的登录逻辑修一下，别碰别的文件')
    } finally {
      await runtime.close()
    }
  })
})
