import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

import {
  RecentMessageIds,
  createFeishuReplySender,
  dispatchMessageEvent,
  type Incoming,
  type IncomingHandler,
} from '../src/channels/feishu.js'
import { createDshHandler } from '../src/runtime/bot.js'
import { WorkerDispatcher } from '../src/workers/dispatcher.js'
import { TaskStore } from '../src/workers/store.js'
import {
  WorkerRunError,
  type WorkerBackend,
  type WorkerHandle,
  type WorkerResult,
  type WorkerSpec,
} from '../src/workers/types.js'

const execFileAsync = promisify(execFile)

function groupEvent(
  messageId: string,
  text: string,
  threadId?: string,
  chatId = 'oc_group',
) {
  return {
    sender: { sender_type: 'user' },
    message: {
      message_id: messageId,
      chat_id: chatId,
      chat_type: 'group',
      message_type: 'text',
      content: JSON.stringify({ text: `@_user_1 ${text}` }),
      mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'MyLuLu' }],
      ...(threadId ? { thread_id: threadId } : {}),
    },
  }
}

async function settle(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve))
}

test('group replies go back to the original thread through the reply API', async () => {
  const replies: Array<{ messageId: string; text: string; replyInThread: boolean }> = []
  const channelTexts: string[] = []
  const received: Incoming[] = []
  const handler: IncomingHandler = async (message, sendText) => {
    received.push(message)
    await sendText(message.chatId, '回复')
  }
  dispatchMessageEvent(groupEvent('om_group_thread', '你好', 'omt_a'), {
    botOpenId: 'ou_bot',
    seen: new RecentMessageIds(),
    sendText: async (_chatId, text) => {
      channelTexts.push(text)
    },
    replyText: async (messageId, text, replyInThread) => {
      replies.push({ messageId, text, replyInThread })
    },
    onMessage: handler,
  })
  await settle()
  assert.equal(received.length, 1)
  assert.equal(received[0]?.chatType, 'group')
  assert.equal(received[0]?.threadId, 'omt_a')
  assert.equal(received[0]?.text, '你好')
  assert.deepEqual(replies, [
    { messageId: 'om_group_thread', text: '回复', replyInThread: true },
  ])
  assert.deepEqual(channelTexts, [])

  dispatchMessageEvent(groupEvent('om_group_main', '主聊天', undefined), {
    botOpenId: 'ou_bot',
    seen: new RecentMessageIds(),
    sendText: async () => {},
    replyText: async (messageId, text, replyInThread) => {
      replies.push({ messageId, text, replyInThread })
    },
    onMessage: handler,
  })
  await settle()
  assert.deepEqual(replies.at(-1), {
    messageId: 'om_group_main',
    text: '回复',
    replyInThread: false,
  })
})

test('reply sender serializes text and card replies with reply_in_thread flags', async () => {
  const requests: unknown[] = []
  const sender = createFeishuReplySender({
    im: {
      message: {
        async reply(payload) {
          requests.push(payload)
          return { code: 0, data: { message_id: 'om_reply_card' } }
        },
      },
    },
  })
  await sender.replyText('om_source', '你好', true)
  const cardId = await sender.replyCard(
    'om_source',
    { config: { update_multi: true }, elements: [] },
    false,
  )
  assert.equal(cardId, 'om_reply_card')
  assert.deepEqual(requests, [
    {
      path: { message_id: 'om_source' },
      data: {
        msg_type: 'text',
        content: JSON.stringify({ text: '你好' }),
        reply_in_thread: true,
      },
    },
    {
      path: { message_id: 'om_source' },
      data: {
        msg_type: 'interactive',
        content: JSON.stringify({ config: { update_multi: true }, elements: [] }),
        reply_in_thread: false,
      },
    },
  ])
})

test('DSH session keys isolate group threads and private/chat reset semantics from each other', async () => {
  const values = new Map<string, string>()
  const events: string[] = []
  const sessions = {
    async get(key: string) {
      events.push(`get:${key}`)
      return values.get(key)
    },
    async set(key: string, sessionId: string) {
      events.push(`set:${key}:${sessionId}`)
      values.set(key, sessionId)
    },
    async clear(key: string) {
      events.push(`clear:${key}`)
      values.delete(key)
    },
  }
  const asks: Array<{ text: string; sessionId: string | undefined }> = []
  let sequence = 0
  const handler = createDshHandler({
    sessions,
    ask: async (text, sessionId) => {
      asks.push({ text, sessionId })
      return {
        text: `答:${text}`,
        sessionId: sessionId ?? `session-${++sequence}`,
      }
    },
  })
  const sent: string[] = []
  const sendText = async (_chatId: string, text: string) => {
    sent.push(text)
  }
  const sendGroup = (messageId: string, text: string, threadId?: string) =>
    handler(
      {
        chatId: 'oc_group',
        messageId,
        text,
        chatType: 'group',
        ...(threadId ? { threadId } : {}),
      },
      sendText,
    )

  await sendGroup('om_1', 'A1', 'omt_a')
  await sendGroup('om_2', 'B1', 'omt_b')
  await sendGroup('om_3', 'A2', 'omt_a')
  await sendGroup('om_4', '/new', 'omt_a')
  await sendGroup('om_5', 'A3', 'omt_a')
  await sendGroup('om_6', 'B2', 'omt_b')

  assert.deepEqual(
    asks.map((call) => call.sessionId),
    [undefined, undefined, 'session-1', undefined, 'session-2'],
  )
  assert.equal(values.get('group:v2:oc_group:thread:omt_a'), 'session-3')
  assert.equal(values.get('group:v2:oc_group:thread:omt_b'), 'session-2')
  assert.ok(events.includes('clear:group:v2:oc_group:thread:omt_a'))
  assert.ok(!events.includes('clear:group:v2:oc_group:thread:omt_b'))
  assert.equal(sent.filter((line) => line === '已开启新对话').length, 1)
  assert.ok(sent.includes('答:A1'))
  assert.ok(sent.includes('答:B2'))
})

test('group threads use separate DSH queues so one slow thread does not block another', { timeout: 10_000 }, async () => {
  let releaseFirst!: () => void
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  let markFirstStarted!: () => void
  const firstStarted = new Promise<void>((resolve) => {
    markFirstStarted = resolve
  })
  const handler = createDshHandler({
    sessions: {
      async get() {
        return undefined
      },
      async set() {},
      async clear() {},
    },
    ask: async (text) => {
      if (text === '慢线程') {
        markFirstStarted()
        await firstGate
      }
      return { text: `答:${text}`, sessionId: 'session-one' }
    },
  })
  const finished: string[] = []
  const first = handler(
    {
      chatId: 'oc_group',
      messageId: 'om_slow_a',
      text: '慢线程',
      chatType: 'group',
      threadId: 'omt_a',
    },
    async (_chatId, text) => {
      finished.push(text)
    },
  )
  await firstStarted
  const second = handler(
    {
      chatId: 'oc_group',
      messageId: 'om_fast_b',
      text: '快线程',
      chatType: 'group',
      threadId: 'omt_b',
    },
    async (_chatId, text) => {
      finished.push(text)
    },
  )

  const secondCompletedWhileFirstBlocked = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), 200)
    void second.then(() => {
      clearTimeout(timer)
      resolve(true)
    })
  })
  releaseFirst()
  await Promise.all([first, second])

  assert.equal(secondCompletedWhileFirstBlocked, true)
  assert.ok(finished.includes('答:慢线程'))
  assert.ok(finished.includes('答:快线程'))
})

async function withTemp(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mylulu-group-worker-'))
  try {
    await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

class PendingBackend implements WorkerBackend {
  readonly name = 'codex' as const

  async start(_spec: WorkerSpec): Promise<WorkerHandle> {
    let rejectWait!: (error: unknown) => void
    const wait = new Promise<WorkerResult>((_resolve, reject) => {
      rejectWait = reject
    })
    return {
      wait: () => wait,
      stop: async () => {
        rejectWait(new WorkerRunError('stopped', 'stopped'))
      },
    }
  }
}

test('WorkerDispatcher stores thread binding and scopes status/stop/result to the current thread', { timeout: 10_000 }, async () => {
  await withTemp(async (directory) => {
    const repo = path.join(directory, 'repo')
    await mkdir(repo)
    await execFileAsync('git', ['-C', repo, 'init'])
    await execFileAsync('git', ['-C', repo, 'config', 'user.email', 'group-test@example.invalid'])
    await execFileAsync('git', ['-C', repo, 'config', 'user.name', 'Group Test'])
    await execFileAsync('git', ['-C', repo, 'config', 'commit.gpgsign', 'false'])
    await writeFile(path.join(repo, 'README.md'), 'base\n', 'utf8')
    await execFileAsync('git', ['-C', repo, 'add', 'README.md'])
    await execFileAsync('git', ['-C', repo, 'commit', '-m', 'initial'])

    const dispatcher = new WorkerDispatcher({
      taskStore: new TaskStore(path.join(directory, 'tasks.json')),
      worktreeRoot: path.join(directory, 'worktrees'),
      backends: [new PendingBackend()],
      progressDelayMs: 0,
    })
    try {
      await dispatcher.initialize()
      const a = await dispatcher.start({
        chatId: 'oc_group',
        projectPath: repo,
        instruction: 'A 任务',
        chatType: 'group',
        threadId: 'omt_a',
        sourceMessageId: 'om_a',
      })
      const b = await dispatcher.start({
        chatId: 'oc_group',
        projectPath: repo,
        instruction: 'B 任务',
        chatType: 'group',
        threadId: 'omt_b',
        sourceMessageId: 'om_b',
      })
      const top = await dispatcher.start({
        chatId: 'oc_group',
        projectPath: repo,
        instruction: '主聊天任务',
        chatType: 'group',
      })

      assert.equal(a.chatType, 'group')
      assert.equal(a.threadId, 'omt_a')
      assert.equal(a.sourceMessageId, 'om_a')
      assert.deepEqual((await dispatcher.list('oc_group', 'omt_a')).map((t) => t.id), [a.id])
      assert.deepEqual((await dispatcher.list('oc_group', 'omt_b')).map((t) => t.id), [b.id])
      assert.deepEqual((await dispatcher.list('oc_group')).map((t) => t.id), [top.id])
      assert.equal(await dispatcher.get(b.id, 'oc_group', 'omt_a'), undefined)
      assert.equal((await dispatcher.get(b.id, 'oc_group', 'omt_b'))?.id, b.id)
      assert.equal(await dispatcher.stop(b.id, 'oc_group', 'omt_a'), undefined)
      assert.equal((await dispatcher.get(b.id, 'oc_group', 'omt_b'))?.status, 'running')
      const stopped = await dispatcher.stop(b.id, 'oc_group', 'omt_b')
      assert.equal(stopped?.status, 'stopped')
      assert.equal((await dispatcher.get(b.id, 'oc_group', 'omt_b'))?.status, 'stopped')
    } finally {
      await dispatcher.shutdown()
    }
  })
})

test('runtime worker commands in group chats are private-only and preserve no group project side effects', async () => {
  const startRequests: unknown[] = []
  const listCalls: unknown[] = []
  const getCalls: unknown[] = []
  const stopCalls: unknown[] = []
  const workers = {
    async start(request: unknown) {
      startRequests.push(request)
      return {
        id: 'task-group',
        chatId: 'oc_group',
        projectPath: '/repo',
        worktreePath: '/worktrees/task-group',
        instruction: '群任务',
        backend: 'codex' as const,
        chatType: 'group' as const,
        threadId: 'omt_a',
        sourceMessageId: 'om_a',
        status: 'running' as const,
        createdAt: '2026-12-30T00:00:00.000Z',
      }
    },
    async list(chatId?: string, threadId?: string) {
      listCalls.push({ chatId, threadId })
      return []
    },
    async get(id: string, chatId?: string, threadId?: string) {
      getCalls.push({ id, chatId, threadId })
      return undefined
    },
    async stop(id: string, chatId?: string, threadId?: string) {
      stopCalls.push({ id, chatId, threadId })
      return undefined
    },
  }
  const handler = createDshHandler({
    ask: async () => ({ text: 'DSH', sessionId: 'session' }),
    sessions: {
      async get() {
        return undefined
      },
      async set() {},
      async clear() {},
    },
    workers,
  })
  const replies: string[] = []
  const sendText = async (_chat: string, text: string) => {
    replies.push(text)
  }
  const incoming = (text: string): Incoming => ({
    chatId: 'oc_group',
    messageId: 'om_command',
    text,
    chatType: 'group',
    threadId: 'omt_a',
  })

  for (const text of [
    '/task /repo :: 群任务',
    '/status',
    '/status task-group',
    '/stop task-group',
    '/result task-group',
  ]) {
    await handler(incoming(text), sendText)
    assert.equal(replies.at(-1), '项目操作请在私聊中使用', text)
  }
  assert.deepEqual(startRequests, [])
  assert.deepEqual(listCalls, [])
  assert.deepEqual(getCalls, [])
  assert.deepEqual(stopCalls, [])
})
