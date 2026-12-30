import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

import type { Incoming, SendText } from '../src/channels/feishu.js'
import { createDshHandler } from '../src/runtime/bot.js'
import { ConversationQueue } from '../src/runtime/conversation-queue.js'
import { ConversationContextStore } from '../src/runtime/conversation-context.js'
import { TicketSubscriptionRouter } from '../src/tickets/router.js'
import { WorkerDispatcher } from '../src/workers/dispatcher.js'
import { TaskStore } from '../src/workers/store.js'
import { WorkerRunError } from '../src/workers/types.js'
import type {
  WorkerBackend,
  WorkerHandle,
  WorkerResult,
  WorkerSpec,
  WorkerTask,
} from '../src/workers/types.js'

const execFileAsync = promisify(execFile)

async function withTemp(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mylulu-followup-'))
  try {
    await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function initRepo(repo: string): Promise<void> {
  await mkdir(repo, { recursive: true })
  await execFileAsync('git', ['-C', repo, 'init'])
  await execFileAsync('git', ['-C', repo, 'config', 'user.email', 'followup-test@example.invalid'])
  await execFileAsync('git', ['-C', repo, 'config', 'user.name', 'Followup Test'])
  await execFileAsync('git', ['-C', repo, 'config', 'commit.gpgsign', 'false'])
  await writeFile(path.join(repo, 'README.md'), 'base\n', 'utf8')
  await execFileAsync('git', ['-C', repo, 'add', 'README.md'])
  await execFileAsync('git', ['-C', repo, 'commit', '-m', 'initial'])
}

async function waitFor<T>(
  read: () => Promise<T | undefined>,
  timeoutMs = 8_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await read()
    if (value !== undefined) return value
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
  }
  throw new Error('timed out waiting for Ticket follow-up state')
}

class InteractiveBackend implements WorkerBackend {
  readonly starts: WorkerSpec[] = []
  readonly followUps: Array<{ taskId: string; text: string }> = []
  private handlers = new Map<
    string,
    {
      resolve: (result: WorkerResult) => void
      reject: (error: unknown) => void
    }
  >()

  constructor(
    readonly name: 'codex' | 'dsh' = 'codex',
    private readonly interactive = true,
  ) {}

  async start(spec: WorkerSpec): Promise<WorkerHandle> {
    this.starts.push(spec)
    const promise = new Promise<WorkerResult>((resolve, reject) => {
      this.handlers.set(spec.taskId, { resolve, reject })
    })
    const backend = this
    return {
      async stop() {
        backend.handlers.get(spec.taskId)?.reject(
          new WorkerRunError('stopped', 'stopped'),
        )
      },
      ...(this.interactive
        ? {
            async sendFollowUp(text: string) {
              backend.followUps.push({ taskId: spec.taskId, text })
            },
          }
        : {}),
      wait: () => promise,
    }
  }

  resolve(id: string, result: WorkerResult): void {
    this.handlers.get(id)?.resolve(result)
  }

  fail(id: string, error: unknown): void {
    this.handlers.get(id)?.reject(error)
  }
}

function incoming(text: string, chatId = 'oc_private', threadId?: string): Incoming {
  return {
    chatId,
    messageId: `om_${Math.random().toString(36).slice(2)}`,
    text,
    ...(threadId ? { chatType: 'group', threadId } : {}),
  }
}

function collector(): { sent: string[]; sendText: SendText } {
  const sent: string[] = []
  return {
    sent,
    sendText: async (_chatId, text) => {
      sent.push(text)
    },
  }
}

test('a running Ticket receives a follow-up from its original thread without creating another Assignment', { timeout: 15_000 }, async () => {
  await withTemp(async (directory) => {
    const repo = path.join(directory, 'repo')
    await initRepo(repo)
    const backend = new InteractiveBackend('codex', true)
    const dispatcher = new WorkerDispatcher({
      taskStore: new TaskStore(path.join(directory, 'tasks.json')),
      worktreeRoot: path.join(directory, 'worktrees'),
      backends: [backend],
      timeoutMs: 10_000,
      progressDelayMs: 0,
    })
    const context = new ConversationContextStore(path.join(directory, 'contexts.json'))
    const router = new TicketSubscriptionRouter({ workers: dispatcher, context })
    try {
      await dispatcher.initialize()
      const created = await dispatcher.start({
        chatId: 'oc_private',
        projectPath: repo,
        instruction: '检查测试入口',
        backend: 'codex',
      })
      await context.update('oc_private', { lastTaskId: created.id })

      const routed = await router.route({
        scope: { chatId: 'oc_private', chatType: 'p2p' },
        text: '继续刚才的检查，顺便看一下日志',
        messageId: 'om_follow_1',
      })
      assert.equal(routed.handled, true)
      assert.equal(routed.action, 'followup')
      assert.equal(routed.ticketId, created.id)
      assert.match(routed.reply ?? '', new RegExp(`已把补充要求交给任务 ${created.id}`))
      assert.deepEqual(backend.followUps, [
        { taskId: created.id, text: '继续刚才的检查，顺便看一下日志' },
      ])
      const ticket = await dispatcher.get(created.id, 'oc_private')
      assert.equal(ticket?.assignments?.length, 1)
      assert.equal(ticket?.status, 'running')
      assert.equal(ticket?.followUps?.length, 1)
      assert.equal(ticket?.followUps?.[0]?.delivery, 'delivered')

      backend.resolve(created.id, { result: 'FIRST_DONE' })
      const done = await waitFor(async () => {
        const task = await dispatcher.get(created.id, 'oc_private')
        return task?.status === 'completed' ? task : undefined
      })
      assert.equal(done.result, 'FIRST_DONE')
      assert.equal(done.assignments?.length, 1)
    } finally {
      await dispatcher.shutdown()
    }
  })
})

test('follow-ups for a Ticket without interactive executor are queued and continue in a new Assignment on the same Ticket', { timeout: 15_000 }, async () => {
  await withTemp(async (directory) => {
    const repo = path.join(directory, 'repo')
    await initRepo(repo)
    const backend = new InteractiveBackend('codex', false)
    const dispatcher = new WorkerDispatcher({
      taskStore: new TaskStore(path.join(directory, 'tasks.json')),
      worktreeRoot: path.join(directory, 'worktrees'),
      backends: [backend],
      timeoutMs: 10_000,
      progressDelayMs: 0,
    })
    const context = new ConversationContextStore(path.join(directory, 'contexts.json'))
    const router = new TicketSubscriptionRouter({ workers: dispatcher, context })
    try {
      await dispatcher.initialize()
      const created = await dispatcher.start({
        chatId: 'oc_private',
        projectPath: repo,
        instruction: '检查测试入口',
        backend: 'codex',
      })
      await context.update('oc_private', { lastTaskId: created.id })
      const routed = await router.route({
        scope: { chatId: 'oc_private', chatType: 'p2p' },
        text: '继续刚才的检查，顺便看一下日志',
      })
      assert.equal(routed.handled, true)
      assert.equal(routed.outcome?.delivered, 'queued')
      assert.equal((await dispatcher.get(created.id))?.assignments?.length, 1)

      backend.resolve(created.id, { result: 'FIRST_ASSIGNMENT_DONE' })
      const secondStarted = await waitFor(async () => {
        const task = await dispatcher.get(created.id, 'oc_private')
        return task?.assignments?.length === 2 ? task : undefined
      })
      assert.equal(secondStarted.status, 'running')
      assert.equal(secondStarted.assignments?.[0]?.status, 'ended')
      assert.equal(secondStarted.assignments?.[1]?.status, 'running')
      assert.equal(secondStarted.reports?.[0]?.state, 'ready')
      assert.equal(secondStarted.reports?.[0]?.summary, 'FIRST_ASSIGNMENT_DONE')
      assert.equal(backend.starts.length, 2)
      assert.match(backend.starts[1]?.instruction ?? '', /看一下日志/)
      assert.equal(secondStarted.followUps?.[0]?.delivery, 'delivered')

      backend.resolve(created.id, { result: 'SECOND_ASSIGNMENT_DONE' })
      const done = await waitFor(async () => {
        const task = await dispatcher.get(created.id, 'oc_private')
        return task?.status === 'completed' && task.assignments?.length === 2
          ? task
          : undefined
      })
      assert.equal(done.result, 'SECOND_ASSIGNMENT_DONE')
      assert.equal(done.reports?.at(-1)?.state, 'ready')
      assert.equal(done.assignments?.every((assignment) => assignment.status === 'ended'), true)
    } finally {
      await dispatcher.shutdown()
    }
  })
})

test('multiple Tickets in the same chat do not receive each other messages, and an ambiguous follow-up asks first', { timeout: 15_000 }, async () => {
  await withTemp(async (directory) => {
    const repo = path.join(directory, 'repo')
    await initRepo(repo)
    const backend = new InteractiveBackend('codex', true)
    const dispatcher = new WorkerDispatcher({
      taskStore: new TaskStore(path.join(directory, 'tasks.json')),
      worktreeRoot: path.join(directory, 'worktrees'),
      backends: [backend],
      timeoutMs: 10_000,
      progressDelayMs: 0,
    })
    const context = new ConversationContextStore(path.join(directory, 'contexts.json'))
    const router = new TicketSubscriptionRouter({ workers: dispatcher, context })
    try {
      await dispatcher.initialize()
      const first = await dispatcher.start({
        chatId: 'oc_private',
        projectPath: repo,
        instruction: '第一项检查',
        backend: 'codex',
      })
      await new Promise((resolve) => setTimeout(resolve, 5))
      const second = await dispatcher.start({
        chatId: 'oc_private',
        projectPath: repo,
        instruction: '第二项检查',
        backend: 'codex',
      })
      // Last referenced Ticket is second: only it receives the message.
      await context.update('oc_private', { lastTaskId: second.id })
      const explicit = await router.route({
        scope: { chatId: 'oc_private', chatType: 'p2p' },
        text: '继续刚才的任务',
      })
      assert.equal(explicit.handled, true)
      assert.equal(explicit.ticketId, second.id)
      assert.deepEqual(backend.followUps.map((item) => item.taskId), [second.id])
      assert.equal((await dispatcher.get(first.id))?.followUps?.length ?? 0, 0)

      // Without a current reference, two active Tickets force clarification.
      await context.clear('oc_private')
      const ambiguous = await router.route({
        scope: { chatId: 'oc_private', chatType: 'p2p' },
        text: '继续刚才的任务',
      })
      assert.equal(ambiguous.handled, true)
      assert.equal(ambiguous.action, 'clarify')
      assert.match(ambiguous.reply ?? '', /要继续哪个任务/)
      const pending = await context.get('oc_private')
      assert.equal(pending.pendingAction?.action, 'ticket_followup')
      assert.deepEqual(pending.candidates?.map((item) => item.id), [first.id, second.id])
      assert.equal(backend.followUps.length, 1)

      const selected = await router.route({
        scope: { chatId: 'oc_private', chatType: 'p2p' },
        text: '第二个',
      })
      assert.equal(selected.handled, true)
      assert.equal(selected.action, 'followup')
      assert.equal(selected.ticketId, second.id)
      assert.deepEqual(backend.followUps.map((item) => item.taskId), [second.id, second.id])
      const after = await context.get('oc_private')
      assert.equal(after.pendingAction, undefined)
    } finally {
      await dispatcher.shutdown()
    }
  })
})

test('a follow-up in another Feishu thread cannot reach a Ticket subscribed to a different thread', { timeout: 15_000 }, async () => {
  await withTemp(async (directory) => {
    const repo = path.join(directory, 'repo')
    await initRepo(repo)
    const backend = new InteractiveBackend('codex', true)
    const dispatcher = new WorkerDispatcher({
      taskStore: new TaskStore(path.join(directory, 'tasks.json')),
      worktreeRoot: path.join(directory, 'worktrees'),
      backends: [backend],
      timeoutMs: 10_000,
      progressDelayMs: 0,
    })
    const context = new ConversationContextStore(path.join(directory, 'contexts.json'))
    const router = new TicketSubscriptionRouter({ workers: dispatcher, context })
    try {
      await dispatcher.initialize()
      const a = await dispatcher.start({
        chatId: 'oc_group',
        chatType: 'group',
        threadId: 'thread-a',
        projectPath: repo,
        instruction: '线程 A 的检查',
        backend: 'codex',
      })
      const b = await dispatcher.start({
        chatId: 'oc_group',
        chatType: 'group',
        threadId: 'thread-b',
        projectPath: repo,
        instruction: '线程 B 的检查',
        backend: 'codex',
      })
      await context.update('group:v2:oc_group:thread:thread-a', { lastTaskId: a.id })
      await context.update('group:v2:oc_group:thread:thread-b', { lastTaskId: b.id })

      const routedA = await router.route({
        scope: { chatId: 'oc_group', chatType: 'group', threadId: 'thread-a' },
        text: '继续刚才的检查，顺便看一下日志',
      })
      assert.equal(routedA.handled, true)
      assert.equal(routedA.ticketId, a.id)
      assert.deepEqual(backend.followUps, [
        { taskId: a.id, text: '继续刚才的检查，顺便看一下日志' },
      ])
      const routedB = await router.route({
        scope: { chatId: 'oc_group', chatType: 'group', threadId: 'thread-b' },
        text: '继续刚才的任务',
      })
      assert.equal(routedB.handled, true)
      assert.equal(routedB.ticketId, b.id)
      assert.equal(backend.followUps.at(-1)?.taskId, b.id)
      const routedOther = await router.route({
        scope: { chatId: 'oc_group', chatType: 'group', threadId: 'thread-c' },
        text: '继续刚才的检查，顺便看一下日志',
      })
      assert.equal(routedOther.handled, false)
      assert.equal(backend.followUps.length, 2)
    } finally {
      await dispatcher.shutdown()
    }
  })
})

test('/new clears references without stopping the Ticket and a later continue request must clarify instead of guessing', { timeout: 15_000 }, async () => {
  await withTemp(async (directory) => {
    const repo = path.join(directory, 'repo')
    await initRepo(repo)
    const backend = new InteractiveBackend('codex', true)
    const dispatcher = new WorkerDispatcher({
      taskStore: new TaskStore(path.join(directory, 'tasks.json')),
      worktreeRoot: path.join(directory, 'worktrees'),
      backends: [backend],
      timeoutMs: 10_000,
      progressDelayMs: 0,
    })
    const context = new ConversationContextStore(path.join(directory, 'contexts.json'))
    const sessions = new Map<string, string>([['oc_private', 'session-old']])
    let askCalls = 0
    const handler = createDshHandler({
      ask: async () => {
        askCalls += 1
        return { text: '普通回答', sessionId: 'session-new' }
      },
      sessions: {
        async get(key) { return sessions.get(key) },
        async set(key, value) { sessions.set(key, value) },
        async clear(key) { sessions.delete(key) },
      },
      workers: dispatcher,
      conversationContext: context,
      conversationQueue: new ConversationQueue(),
    })
    const { sent, sendText } = collector()
    try {
      await dispatcher.initialize()
      const created = await dispatcher.start({
        chatId: 'oc_private',
        projectPath: repo,
        instruction: '需要持续运行的任务',
        backend: 'codex',
      })
      await context.update('oc_private', { lastTaskId: created.id })

      await handler(incoming('/new'), sendText)
      assert.equal(sent.at(-1), '已开启新对话')
      assert.equal(sessions.has('oc_private'), false)
      const afterNew = await context.get('oc_private')
      assert.equal(afterNew.lastTaskId, undefined)
      assert.equal(afterNew.referencesCleared, true)
      assert.equal((await dispatcher.get(created.id))?.status, 'running')

      await handler(incoming('继续刚才的任务'), sendText)
      assert.match(sent.at(-1) ?? '', /要继续哪个任务|继续哪个任务/)
      assert.equal(askCalls, 0)
      assert.equal(backend.followUps.length, 0)
      assert.equal((await dispatcher.get(created.id))?.status, 'running')
    } finally {
      await dispatcher.shutdown()
    }
  })
})

test('stopping one Ticket does not stop another and a stopped Ticket is not revived by ordinary chat; explicit restart is handled by the Coordinator', { timeout: 15_000 }, async () => {
  await withTemp(async (directory) => {
    const repo = path.join(directory, 'repo')
    await initRepo(repo)
    const backend = new InteractiveBackend('codex', true)
    const dispatcher = new WorkerDispatcher({
      taskStore: new TaskStore(path.join(directory, 'tasks.json')),
      worktreeRoot: path.join(directory, 'worktrees'),
      backends: [backend],
      timeoutMs: 10_000,
      progressDelayMs: 0,
    })
    const context = new ConversationContextStore(path.join(directory, 'contexts.json'))
    const router = new TicketSubscriptionRouter({ workers: dispatcher, context })
    try {
      await dispatcher.initialize()
      const first = await dispatcher.start({
        chatId: 'oc_private',
        projectPath: repo,
        instruction: '保留的任务',
        backend: 'codex',
      })
      const second = await dispatcher.start({
        chatId: 'oc_private',
        projectPath: repo,
        instruction: '要停止的任务',
        backend: 'codex',
      })
      await context.update('oc_private', { lastTaskId: second.id })
      const stopped = await dispatcher.stop(second.id, 'oc_private')
      assert.equal(stopped?.status, 'stopped')
      assert.equal((await dispatcher.get(first.id))?.status, 'running')
      await waitFor(async () => {
        const task = await dispatcher.get(second.id, 'oc_private')
        return task?.lastReport ? task : undefined
      })
      const startsBefore = backend.starts.length

      const revive = await router.route({
        scope: { chatId: 'oc_private', chatType: 'p2p' },
        text: '继续刚才的检查，顺便看一下日志',
      })
      assert.equal(revive.handled, true)
      assert.equal(revive.action, 'stopped')
      assert.match(revive.reply ?? '', /已停止/)
      assert.equal(backend.starts.length, startsBefore)
      assert.equal(backend.followUps.length, 0)

      // The other Ticket remains reachable.
      await context.update('oc_private', { lastTaskId: first.id })
      const other = await router.route({
        scope: { chatId: 'oc_private', chatType: 'p2p' },
        text: '继续刚才的任务',
      })
      assert.equal(other.handled, true)
      assert.equal(other.ticketId, first.id)
      assert.deepEqual(backend.followUps.at(-1), {
        taskId: first.id,
        text: '继续刚才的任务',
      })
    } finally {
      await dispatcher.shutdown()
    }
  })
})

test('an ended Ticket hands ordinary follow-up messages back to the Coordinator, while explicit continue creates a new Assignment', { timeout: 15_000 }, async () => {
  await withTemp(async (directory) => {
    const repo = path.join(directory, 'repo')
    await initRepo(repo)
    const backend = new InteractiveBackend('codex', false)
    const dispatcher = new WorkerDispatcher({
      taskStore: new TaskStore(path.join(directory, 'tasks.json')),
      worktreeRoot: path.join(directory, 'worktrees'),
      backends: [backend],
      timeoutMs: 10_000,
      progressDelayMs: 0,
    })
    const context = new ConversationContextStore(path.join(directory, 'contexts.json'))
    const router = new TicketSubscriptionRouter({ workers: dispatcher, context })
    let askCalls = 0
    const handler = createDshHandler({
      ask: async () => {
        askCalls += 1
        return { text: 'COORDINATOR_HANDLED', sessionId: 'session-1' }
      },
      sessions: {
        async get() { return 'session-1' },
        async set() {},
        async clear() {},
      },
      workers: dispatcher,
      conversationContext: context,
      conversationQueue: new ConversationQueue(),
    })
    const { sent, sendText } = collector()
    try {
      await dispatcher.initialize()
      const created = await dispatcher.start({
        chatId: 'oc_private',
        projectPath: repo,
        instruction: '会结束的任务',
        backend: 'codex',
      })
      await context.update('oc_private', { lastTaskId: created.id })
      backend.resolve(created.id, { result: 'ENDED_OK' })
      await waitFor(async () => {
        const task = await dispatcher.get(created.id, 'oc_private')
        return task?.status === 'completed' ? task : undefined
      })

      const contextOnly = await router.route({
        scope: { chatId: 'oc_private', chatType: 'p2p' },
        text: '补充看一下日志',
      })
      assert.equal(contextOnly.handled, false)
      await handler(incoming('补充看一下日志'), sendText)
      assert.equal(askCalls, 1)
      assert.equal(sent.at(-1), 'COORDINATOR_HANDLED')
      assert.equal((await dispatcher.get(created.id))?.assignments?.length, 1)

      const continued = await router.route({
        scope: { chatId: 'oc_private', chatType: 'p2p' },
        text: '继续刚才的任务，并补充检查日志',
        messageId: 'om_continue',
      })
      assert.equal(continued.handled, true)
      assert.equal(continued.action, 'continue')
      assert.equal(continued.ticketId, created.id)
      const resumed = await dispatcher.get(created.id, 'oc_private')
      assert.equal(resumed?.assignments?.length, 2)
      assert.equal(resumed?.status, 'running')
      assert.match(resumed?.instruction ?? '', /补充检查日志/)
    } finally {
      await dispatcher.shutdown()
    }
  })
})

test('handler routes a follow-up to the Ticket, but a message only mentioning the task as context still goes to the Coordinator', { timeout: 15_000 }, async () => {
  await withTemp(async (directory) => {
    const repo = path.join(directory, 'repo')
    await initRepo(repo)
    const backend = new InteractiveBackend('codex', true)
    const dispatcher = new WorkerDispatcher({
      taskStore: new TaskStore(path.join(directory, 'tasks.json')),
      worktreeRoot: path.join(directory, 'worktrees'),
      backends: [backend],
      timeoutMs: 10_000,
      progressDelayMs: 0,
    })
    const context = new ConversationContextStore(path.join(directory, 'contexts.json'))
    let askCalls = 0
    const handler = createDshHandler({
      ask: async () => {
        askCalls += 1
        return { text: 'CONTEXT_ONLY_REPLY', sessionId: 'session-ctx' }
      },
      sessions: {
        async get() { return 'session-ctx' },
        async set() {},
        async clear() {},
      },
      workers: dispatcher,
      conversationContext: context,
      conversationQueue: new ConversationQueue(),
    })
    const { sent, sendText } = collector()
    try {
      await dispatcher.initialize()
      const created = await dispatcher.start({
        chatId: 'oc_private',
        projectPath: repo,
        instruction: '检查日志',
        backend: 'codex',
      })
      await context.update('oc_private', { lastTaskId: created.id })
      await handler(incoming('这个任务的结果是什么？'), sendText)
      assert.equal(askCalls, 1)
      assert.equal(sent.at(-1), 'CONTEXT_ONLY_REPLY')
      assert.equal(backend.followUps.length, 0)

      // The ticket id is mentioned, but the message only asks for context and
      // does not authorize execution; still handled by Coordinator.
      await handler(incoming(`继续刚才那个项目，不是任务 ${created.id}`), sendText)
      assert.equal(askCalls, 2)
      assert.equal(backend.followUps.length, 0)

      await handler(incoming('继续刚才的任务，顺便检查日志'), sendText)
      assert.equal(askCalls, 2)
      assert.equal(backend.followUps.length, 1)
      assert.equal(backend.followUps[0]?.taskId, created.id)
      assert.match(sent.at(-1) ?? '', new RegExp(`已把补充要求交给任务 ${created.id}`))
    } finally {
      await dispatcher.shutdown()
    }
  })
})

test('switching backend never replaces a running Assignment; an ended Ticket gets a new Assignment with the explicitly requested backend', { timeout: 15_000 }, async () => {
  await withTemp(async (directory) => {
    const repo = path.join(directory, 'repo')
    await initRepo(repo)
    const codex = new InteractiveBackend('codex', true)
    const dsh = new InteractiveBackend('dsh', true)
    const dispatcher = new WorkerDispatcher({
      taskStore: new TaskStore(path.join(directory, 'tasks.json')),
      worktreeRoot: path.join(directory, 'worktrees'),
      backends: [codex, dsh],
      timeoutMs: 10_000,
      progressDelayMs: 0,
    })
    const context = new ConversationContextStore(path.join(directory, 'contexts.json'))
    const router = new TicketSubscriptionRouter({ workers: dispatcher, context })
    try {
      await dispatcher.initialize()
      const created = await dispatcher.start({
        chatId: 'oc_private',
        projectPath: repo,
        instruction: '检查测试入口',
        backend: 'codex',
      })
      await context.update('oc_private', { lastTaskId: created.id })
      const conflict = await router.route({
        scope: { chatId: 'oc_private', chatType: 'p2p' },
        text: '把刚才的检查换成 DSH',
      })
      assert.equal(conflict.handled, true)
      assert.equal(conflict.action, 'clarify')
      assert.match(conflict.reply ?? '', /不会静默替换运行中的后端/)
      assert.equal(dsh.starts.length, 0)
      const stillRunning = await dispatcher.get(created.id, 'oc_private')
      assert.equal(stillRunning?.backend, 'codex')
      assert.equal(stillRunning?.assignments?.length, 1)

      codex.resolve(created.id, { result: 'CODEX_DONE' })
      await waitFor(async () => {
        const task = await dispatcher.get(created.id, 'oc_private')
        return task?.status === 'completed' ? task : undefined
      })
      const switched = await router.route({
        scope: { chatId: 'oc_private', chatType: 'p2p' },
        text: '把刚才的检查换成 DSH，继续检查日志',
        messageId: 'om_switch',
      })
      assert.equal(switched.handled, true)
      assert.equal(switched.action, 'continue')
      assert.equal(switched.ticketId, created.id)
      const switchedTicket = await dispatcher.get(created.id, 'oc_private')
      assert.equal(switchedTicket?.backend, 'dsh')
      assert.equal(switchedTicket?.assignments?.length, 2)
      assert.equal(switchedTicket?.assignments?.[1]?.executor, 'dsh')
      assert.equal(dsh.starts.length, 1)
      dsh.resolve(created.id, { result: 'DSH_DONE' })
      const done = await waitFor(async () => {
        const task = await dispatcher.get(created.id, 'oc_private')
        return task?.status === 'completed' && task.backend === 'dsh' ? task : undefined
      })
      assert.equal(done.result, 'DSH_DONE')
      assert.equal(done.assignments?.[1]?.status, 'ended')
    } finally {
      await dispatcher.shutdown()
    }
  })
})
