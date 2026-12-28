import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import type { SendText } from '../src/channels/feishu.js'
import { MemoryStore } from '../src/memory/store.js'
import { createDshHandler } from '../src/runtime/bot.js'
import { ConversationQueue } from '../src/runtime/conversation-queue.js'
import { ConversationContextStore } from '../src/runtime/conversation-context.js'
import { Scheduler } from '../src/schedules/scheduler.js'
import { ScheduleStore } from '../src/schedules/store.js'
import { ToolActionLedger, type ToolActionResult } from '../src/tools/action-ledger.js'
import { CoordinatorToolRuntime } from '../src/tools/runtime.js'
import type { WorkerRequest, WorkerTask } from '../src/workers/types.js'

const FIXED_NOW = new Date('2026-12-29T00:00:00.000Z')

async function withTemp(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mylulu-n2-'))
  try {
    await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

function baseTask(id: string, instruction: string, status: WorkerTask['status'] = 'running'): WorkerTask {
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
    for (const task of seed) this.tasks.set(task.id, { ...task })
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

  async list(chatId?: string): Promise<WorkerTask[]> {
    return [...this.tasks.values()]
      .filter((task) => chatId === undefined || task.chatId === chatId)
      .map((task) => ({ ...task }))
  }

  async get(id: string): Promise<WorkerTask | undefined> {
    const task = this.tasks.get(id)
    return task ? { ...task } : undefined
  }

  async stop(id: string): Promise<WorkerTask | undefined> {
    const task = this.tasks.get(id)
    if (!task) return undefined
    if (task.status === 'starting' || task.status === 'running') {
      this.stops.push(id)
      task.status = 'stopped'
      task.finishedAt = FIXED_NOW.toISOString()
    }
    return { ...task }
  }
}

async function setup(directory: string, seed = [baseTask('task-a', '代码检查'), baseTask('task-b', '补测试')]) {
  const workers = new StubWorkers(seed)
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
    now: () => FIXED_NOW,
  })
  await runtime.start()
  const sessions = new Map<string, string>()
  const replies: string[] = []
  const sendText: SendText = async (_chatId, text) => {
    replies.push(text)
  }
  const handler = createDshHandler({
    ask: async () => ({ text: 'DSH', sessionId: 'session-n2' }),
    sessions: {
      async get(key) {
        return sessions.get(key)
      },
      async set(key, value) {
        sessions.set(key, value)
      },
      async clear(key) {
        sessions.delete(key)
      },
    },
    memory,
    workers,
    toolRuntime: runtime,
    conversationContext: context,
    conversationQueue: new ConversationQueue(),
  })
  return { runtime, workers, memory, context, scheduler, handler, sendText, replies }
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
      body: JSON.stringify({ tool, args, callId: 'call_n2' }),
    })
    return (await response.json()) as ToolActionResult
  } finally {
    turn.close()
  }
}

test('a refreshed status list binds 最后一个 to the newly displayed task', async () => {
  await withTemp(async (directory) => {
    const { runtime, workers, context } = await setup(directory)
    try {
      await context.update('oc_private', { lastTaskId: 'task-a' })
      await callTool(runtime, '列出全部任务', 'worker_status')
      workers.tasks.set('task-c', baseTask('task-c', '检查日志'))
      const status = await callTool(runtime, '再列一次', 'worker_status')
      assert.deepEqual((status.tasks as WorkerTask[]).map(t => t.id), ['task-a', 'task-b', 'task-c'])
      await callTool(runtime, '停掉最后一个', 'worker_stop')
      assert.deepEqual(workers.stops, ['task-c'])
    } finally {
      await runtime.close()
    }
  })
})

test('slash and tool status show the same recent ten tasks and bind the same positions', async () => {
  await withTemp(async (directory) => {
    const seed = Array.from({ length: 12 }, (_, i) => ({
      ...baseTask('task-' + i, '检查项目 ' + i),
      createdAt: new Date(FIXED_NOW.getTime() + i * 1000).toISOString(),
    })).reverse()
    const { runtime, workers, context, handler, sendText, replies } = await setup(directory, seed)
    try {
      const ids = seed.slice(0, 10).reverse().map(t => t.id)
      await handler({ chatId: 'oc_private', messageId: 'list', text: '/status' }, sendText)
      assert.deepEqual(replies[0]?.match(/task-\d+/g), ids)
      const status = await callTool(runtime, '再查一下进度', 'worker_status', { taskId: 'task-11' })
      assert.deepEqual((status.tasks as WorkerTask[]).map(t => t.id), ids)
      assert.deepEqual((await context.get('oc_private')).candidates?.map(c => c.id), ids)
      await callTool(runtime, '停掉第十一个', 'worker_stop', { taskId: 'task-11' })
      assert.deepEqual(workers.stops, [])
      await callTool(runtime, '停掉最后一个', 'worker_stop')
      assert.deepEqual(workers.stops, ['task-11'])
    } finally {
      await runtime.close()
    }
  })
})

test('N2 ambiguous stop lists ordered candidates and "第二个" stops the displayed second task', async () => {
  await withTemp(async (directory) => {
    const setupResult = await setup(directory)
    try {
      const first = await callTool(setupResult.runtime, '停一下', 'worker_stop', {})
      assert.equal(first.ok, false)
      assert.equal(first.clarify, true)
      const listed = first.candidates as Array<{ id: string; label: string }>
      assert.deepEqual(listed.map((item) => item.id), ['task-a', 'task-b'])
      assert.equal(setupResult.workers.stops.length, 0)
      const contextAfter = await setupResult.context.get('oc_private')
      assert.equal(contextAfter.pendingAction?.action, 'worker_stop')
      assert.deepEqual(contextAfter.candidates?.map((item) => item.id), ['task-a', 'task-b'])

      // Insert a third task after the list was shown; the second remains B.
      await setupResult.workers.start({
        chatId: 'oc_private',
        projectPath: '/repo',
        instruction: '新增的第三个任务',
      })
      const second = await callTool(setupResult.runtime, '第二个', 'worker_stop', {})
      assert.equal(second.ok, true)
      assert.equal(second.taskId, 'task-b')
      assert.equal(setupResult.workers.stops.length, 1)
      assert.equal(setupResult.workers.stops[0], 'task-b')
      assert.equal(setupResult.workers.tasks.get('task-a')?.status, 'running')
      assert.equal(setupResult.workers.tasks.get('task-b')?.status, 'stopped')
      assert.equal(setupResult.workers.tasks.get('new-task-1')?.status, 'running')
      const cleared = await setupResult.context.get('oc_private')
      assert.equal(cleared.pendingAction, undefined)
      assert.equal(cleared.lastTaskId, 'task-b')
    } finally {
      await setupResult.runtime.close()
      await setupResult.scheduler.stop()
    }
  })
})

test('N2 a candidate that ended naturally is reported and does not substitute another task', async () => {
  await withTemp(async (directory) => {
    const setupResult = await setup(directory)
    try {
      const listed = await callTool(setupResult.runtime, '停一下', 'worker_stop', {})
      assert.equal(listed.ok, false)
      assert.equal(listed.clarify, true)
      setupResult.workers.tasks.get('task-b')!.status = 'completed'
      setupResult.workers.tasks.get('task-b')!.result = '已完成结果'
      const selected = await callTool(setupResult.runtime, '第二个', 'worker_stop', {})
      assert.equal(selected.taskId, 'task-b')
      assert.equal(selected.status, 'completed')
      assert.equal(setupResult.workers.stops.length, 0)
      assert.equal(setupResult.workers.tasks.get('task-a')?.status, 'running')
      assert.equal(setupResult.workers.tasks.get('task-b')?.status, 'completed')
    } finally {
      await setupResult.runtime.close()
      await setupResult.scheduler.stop()
    }
  })
})

test('N2 explicit target mismatch is rejected, unique explicit target needs no clarification, and /new requires reselection', async () => {
  await withTemp(async (directory) => {
    const setupResult = await setup(directory)
    try {
      const mismatch = await callTool(
        setupResult.runtime,
        '停掉 task-a',
        'worker_stop',
        { taskId: 'task-b' },
      )
      assert.equal(mismatch.ok, false)
      assert.equal(setupResult.workers.stops.length, 0)
      assert.equal(setupResult.workers.tasks.get('task-a')?.status, 'running')

      await setupResult.handler(
        { chatId: 'oc_private', messageId: 'om_n2_new', text: '/new' },
        setupResult.sendText,
      )
      assert.equal(setupResult.replies.at(-1), '已开启新对话')
      const afterReset = await setupResult.context.get('oc_private')
      assert.equal(afterReset.candidates, undefined)
      assert.equal(afterReset.pendingAction, undefined)

      const fuzzy = await callTool(setupResult.runtime, '停掉刚才那个', 'worker_stop', {})
      assert.equal(fuzzy.ok, false)
      assert.equal(fuzzy.clarify, true)
      assert.equal(setupResult.workers.stops.length, 0)
      const listed = fuzzy.candidates as Array<{ id: string }>
      assert.ok(listed.length >= 2)
      const secondId = listed[1]?.id
      assert.ok(secondId)
      const selected = await callTool(setupResult.runtime, '第二个', 'worker_stop', {})
      assert.equal(selected.ok, true)
      assert.equal(selected.taskId, secondId)
      assert.equal(setupResult.workers.stops.length, 1)
      assert.equal(setupResult.workers.stops[0], secondId)

      // A unique explicit target needs no extra confirmation or list.
      const remaining = [...setupResult.workers.tasks.values()].find(
        (task) => task.status === 'running',
      )
      assert.ok(remaining)
      const unique = await callTool(
        setupResult.runtime,
        `停掉 ${remaining.id}`,
        'worker_stop',
        { taskId: remaining.id },
      )
      assert.equal(unique.ok, true)
      assert.equal(unique.clarify, undefined)
      assert.equal(setupResult.workers.stops.at(-1), remaining.id)
    } finally {
      await setupResult.runtime.close()
      await setupResult.scheduler.stop()
    }
  })
})

test('N2 cancel abandons pending selection and status queries do not stop tasks', async () => {
  await withTemp(async (directory) => {
    const setupResult = await setup(directory)
    try {
      const listed = await callTool(setupResult.runtime, '停一下', 'worker_stop', {})
      assert.equal(listed.clarify, true)
      const cancel = await callTool(setupResult.runtime, '算了', 'worker_stop', {})
      assert.equal(cancel.ok, false)
      assert.equal(cancel.clarify, true)
      assert.equal(setupResult.workers.stops.length, 0)
      const after = await setupResult.context.get('oc_private')
      assert.equal(after.pendingAction, undefined)

      const status = await callTool(setupResult.runtime, '第二个', 'worker_status', {})
      // The old list remains usable for a read query, but it is not a stop.
      assert.equal(status.ok, true)
      assert.equal((status.task as { id: string }).id, 'task-b')
      assert.equal(setupResult.workers.stops.length, 0)
      assert.equal(setupResult.workers.tasks.get('task-a')?.status, 'running')
    } finally {
      await setupResult.runtime.close()
      await setupResult.scheduler.stop()
    }
  })
})


test('N2 cancellation or switching topic clears pending candidates even without a tool call', async () => {
  await withTemp(async (directory) => {
    const setupResult = await setup(directory)
    try {
      const pending = {
        candidates: [
          { kind: 'task' as const, id: 'task-a', label: '代码检查', detail: 'codex · running', status: 'running' as const },
          { kind: 'task' as const, id: 'task-b', label: '补测试', detail: 'codex · running', status: 'running' as const },
        ],
        pendingAction: {
          kind: 'task_select' as const,
          action: 'worker_stop',
          candidateIds: ['task-a', 'task-b'],
          createdAt: FIXED_NOW.toISOString(),
        },
      }
      await setupResult.context.update('oc_private', pending)
      await setupResult.handler(
        { chatId: 'oc_private', messageId: 'om_n2_cancel', text: '算了' },
        setupResult.sendText,
      )
      const afterCancel = await setupResult.context.get('oc_private')
      assert.equal(afterCancel.pendingAction, undefined)
      assert.equal(afterCancel.candidates, undefined)
      assert.equal(setupResult.workers.stops.length, 0)

      await setupResult.context.update('oc_private', pending)
      await setupResult.handler(
        { chatId: 'oc_private', messageId: 'om_n2_topic', text: '今天天气怎么样？' },
        setupResult.sendText,
      )
      const afterTopic = await setupResult.context.get('oc_private')
      assert.equal(afterTopic.pendingAction, undefined)
      assert.equal(afterTopic.candidates, undefined)
      assert.equal(setupResult.workers.stops.length, 0)
    } finally {
      await setupResult.runtime.close()
      await setupResult.scheduler.stop()
    }
  })
})
