import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import type { SendText } from '../src/channels/feishu.js'
import { MemoryStore } from '../src/memory/store.js'
import { createDshHandler, NEW_CHAT_REPLY } from '../src/runtime/bot.js'
import { ConversationQueue } from '../src/runtime/conversation-queue.js'
import { ConversationContextStore } from '../src/runtime/conversation-context.js'
import { Scheduler } from '../src/schedules/scheduler.js'
import { ScheduleStore } from '../src/schedules/store.js'
import { ToolActionLedger, type ToolActionResult } from '../src/tools/action-ledger.js'
import { CoordinatorToolRuntime } from '../src/tools/runtime.js'
import type { WorkerRequest, WorkerTask } from '../src/workers/types.js'

const FIXED_NOW = new Date('2026-12-29T00:00:00.000Z')

async function withTemp(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mylulu-r4-'))
  try {
    await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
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
    const id = `task-new-${this.starts.length}`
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
    this.stops.push(id)
    task.status = 'stopped'
    task.finishedAt = FIXED_NOW.toISOString()
    return { ...task }
  }
}

function task(id: string, status: WorkerTask['status'] = 'running'): WorkerTask {
  return {
    id,
    chatId: 'oc_private',
    projectPath: '/repo',
    worktreePath: `/worktrees/${id}`,
    instruction: `旧任务 ${id}`,
    backend: 'codex',
    status,
    createdAt: FIXED_NOW.toISOString(),
  }
}

async function setup(directory: string, workers: StubWorkers) {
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
  const sessions = new Map<string, string>([['oc_private', 'session-old']])
  const replies: string[] = []
  const sendText: SendText = async (_chatId, text) => {
    replies.push(text)
  }
  const handler = createDshHandler({
    ask: async () => ({ text: 'DSH', sessionId: 'session-new' }),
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
  return { runtime, memory, context, scheduler, sessions, replies, sendText, handler }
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
      body: JSON.stringify({ tool, args, callId: 'call_r4' }),
    })
    return (await response.json()) as ToolActionResult
  } finally {
    turn.close()
  }
}

test('R4 /new clears task references, rejects stale implicit IDs and preserves explicit IDs/history', async () => {
  await withTemp(async (directory) => {
    const workers = new StubWorkers([task('task-a')])
    const setupResult = await setup(directory, workers)
    try {
      await setupResult.memory.remember('全局记忆保持不变')
      await setupResult.context.update('oc_private', {
        lastTaskId: 'task-a',
        lastProject: 'demo',
      })

      const before = await callTool(setupResult.runtime, '刚才那个任务到哪了', 'worker_status')
      assert.equal(before.ok, true)
      assert.equal((before.task as { id: string }).id, 'task-a')

      await setupResult.handler(
        { chatId: 'oc_private', messageId: 'om_new_1', text: '/new' },
        setupResult.sendText,
      )
      assert.equal(setupResult.replies.at(-1), NEW_CHAT_REPLY)
      assert.equal(setupResult.sessions.has('oc_private'), false)
      assert.equal((await setupResult.context.get('oc_private')).lastTaskId, undefined)
      assert.equal((await setupResult.context.get('oc_private')).referencesCleared, true)
      assert.equal(workers.tasks.get('task-a')?.status, 'running')
      assert.equal((await workers.get('task-a'))?.id, 'task-a')
      assert.match(await readFile(path.join(directory, 'MEMORY.md'), 'utf8'), /全局记忆保持不变/)

      const implicitAfterReset = await callTool(
        setupResult.runtime,
        '停掉刚才那个任务',
        'worker_stop',
      )
      assert.equal(implicitAfterReset.ok, false)
      assert.equal(implicitAfterReset.clarify, true)
      assert.equal(workers.stops.length, 0)
      assert.equal(workers.tasks.get('task-a')?.status, 'running')

      // A model supplying an old ID on its own is not authorization.
      const modelSuppliedOldId = await callTool(
        setupResult.runtime,
        '停掉刚才那个任务',
        'worker_stop',
        { taskId: 'task-a' },
      )
      assert.equal(modelSuppliedOldId.ok, false)
      assert.equal(modelSuppliedOldId.clarify, true)
      assert.equal(workers.stops.length, 0)

      const explicitId = await callTool(
        setupResult.runtime,
        '停掉 task-a',
        'worker_stop',
        { taskId: 'task-a' },
      )
      assert.equal(explicitId.ok, true)
      assert.equal(workers.stops.length, 1)
      assert.equal(workers.tasks.get('task-a')?.status, 'stopped')

      // /status still lists history and explicit /status <id> still works.
      await setupResult.handler(
        { chatId: 'oc_private', messageId: 'om_status', text: '/status' },
        setupResult.sendText,
      )
      assert.match(setupResult.replies.at(-1) ?? '', /task-a/)
      await setupResult.handler(
        { chatId: 'oc_private', messageId: 'om_status_id', text: '/status task-a' },
        setupResult.sendText,
      )
      assert.match(setupResult.replies.at(-1) ?? '', /task-a/)

      // A new task B becomes the current reference after the reset.
      const newTask = await callTool(
        setupResult.runtime,
        '给项目补一个测试',
        'worker_start',
        { project: '/repo', instruction: '补一个测试' },
        'om_source_b',
      )
      assert.equal(newTask.ok, true)
      assert.equal(newTask.taskId, 'task-new-1')
      assert.equal(
        (await setupResult.context.get('oc_private')).lastTaskId,
        'task-new-1',
      )
      assert.equal(
        (await setupResult.context.get('oc_private')).referencesCleared,
        false,
      )
      const newReference = await callTool(
        setupResult.runtime,
        '刚才那个任务到哪了',
        'worker_status',
      )
      assert.equal(newReference.ok, true)
      assert.equal((newReference.task as { id: string }).id, 'task-new-1')

      // Reset again: even a single/multiple historical task cannot be selected automatically.
      await setupResult.handler(
        { chatId: 'oc_private', messageId: 'om_new_2', text: '/new' },
        setupResult.sendText,
      )
      assert.equal(setupResult.replies.at(-1), NEW_CHAT_REPLY)
      const afterSecondReset = await callTool(
        setupResult.runtime,
        '停掉刚才那个任务',
        'worker_stop',
        { taskId: 'task-new-1' },
      )
      assert.equal(afterSecondReset.ok, false)
      assert.equal(afterSecondReset.clarify, true)
      assert.equal(workers.tasks.get('task-new-1')?.status, 'running')
      assert.equal(workers.stops.length, 1)

      const listed = await callTool(setupResult.runtime, '停掉刚才那个任务', 'worker_stop')
      assert.equal(listed.ok, false)
      assert.equal(listed.clarify, true)
      assert.ok((listed.candidates as unknown[] | undefined)?.length === 2)
    } finally {
      await setupResult.runtime.close()
      await setupResult.scheduler.stop()
    }
  })
})

test('R4 cleared references survive runtime rebuild and do not leak into another chat', async () => {
  await withTemp(async (directory) => {
    const workers = new StubWorkers([task('task-a')])
    const first = await setup(directory, workers)
    try {
      await first.context.update('oc_private', { lastTaskId: 'task-a', lastProject: 'demo' })
      await first.handler(
        { chatId: 'oc_private', messageId: 'om_new', text: '/new' },
        first.sendText,
      )
      assert.equal(first.replies.at(-1), NEW_CHAT_REPLY)
    } finally {
      await first.runtime.close()
      await first.scheduler.stop()
    }

    const second = await setup(directory, workers)
    try {
      const rebuiltStatus = await callTool(
        second.runtime,
        '刚才那个任务到哪了',
        'worker_status',
      )
      assert.equal(rebuiltStatus.ok, false)
      assert.equal(rebuiltStatus.clarify, true)
      assert.equal(workers.tasks.get('task-a')?.status, 'running')

      const otherChatTurn = second.runtime.beginTurn(
        { chatId: 'oc_other', chatType: 'p2p', sourceMessageId: 'om_other' },
        '停掉刚才那个任务',
      )
      try {
        const other = await callTool(
          second.runtime,
          '停掉刚才那个任务',
          'worker_stop',
          { taskId: 'task-a' },
          'om_other_2',
        )
        assert.equal(other.ok, false)
        assert.equal(workers.stops.length, 0)
      } finally {
        otherChatTurn.close()
      }
    } finally {
      await second.runtime.close()
      await second.scheduler.stop()
    }
  })
})

test('R4 failed reference clearing does not report /new success or clear the session mapping', async () => {
  await withTemp(async (directory) => {
    const workers = new StubWorkers([task('task-a')])
    const sessions = new Map<string, string>([['oc_private', 'session-old']])
    const memory = new MemoryStore(directory)
    await memory.initialize()
    const failingContext = {
      async get() {
        return { lastTaskId: 'task-a', lastProject: 'demo' }
      },
      async update() {
        return {}
      },
      async clear() {
        throw new Error('simulated reference failure')
      },
    }
    const handler = createDshHandler({
      ask: async () => ({ text: 'DSH', sessionId: 'session-new' }),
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
      conversationContext: failingContext as never,
      conversationQueue: new ConversationQueue(),
    })
    const replies: string[] = []
    await handler(
      { chatId: 'oc_private', messageId: 'om_new_failure', text: '/new' },
      async (_chatId, text) => {
        replies.push(text)
      },
    )
    assert.notEqual(replies.at(-1), NEW_CHAT_REPLY)
    assert.match(replies.at(-1) ?? '', /清除会话引用失败/)
    assert.equal(sessions.get('oc_private'), 'session-old')
    assert.equal((await failingContext.get()).lastTaskId, 'task-a')
    assert.equal(workers.tasks.get('task-a')?.status, 'running')
  })
})
