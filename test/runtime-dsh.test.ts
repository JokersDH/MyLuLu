import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { DshError, type Ask } from '../src/agents/dsh/index.js'
import type { Incoming, SendText } from '../src/channels/feishu.js'
import { createDshHandler } from '../src/runtime/bot.js'
import { SessionFileError, createSessionStore, type Sessions } from '../src/runtime/session.js'

function incoming(chatId: string, text: string): Incoming {
  return { chatId, messageId: `om_${Math.random()}`, text }
}

function memorySessions(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial))
  const events: string[] = []
  const sessions: Sessions = {
    async get(chatId) {
      events.push(`get:${chatId}`)
      return values.get(chatId)
    },
    async set(chatId, sessionId) {
      events.push(`set:${chatId}:${sessionId}`)
      values.set(chatId, sessionId)
    },
    async clear(chatId) {
      events.push(`clear:${chatId}`)
      values.delete(chatId)
    },
  }
  return { sessions, values, events }
}

test('reads the mapping, saves the new session before replying, and reuses it', async () => {
  const { sessions, events } = memorySessions()
  const ask: Ask = async (text, sessionId) => {
    events.push(`ask:${text}:${sessionId ?? 'new'}`)
    return { text: `答案:${text}`, sessionId: sessionId ?? 'session-one' }
  }
  const handler = createDshHandler({ ask, sessions })
  const sendText: SendText = async (chatId, text) => {
    events.push(`send:${chatId}:${text}`)
  }

  await handler(incoming('oc_one', '第一问'), sendText)
  await handler(incoming('oc_one', '第二问'), sendText)

  assert.deepEqual(events, [
    'get:oc_one',
    'ask:第一问:new',
    'set:oc_one:session-one',
    'send:oc_one:答案:第一问',
    'get:oc_one',
    'ask:第二问:session-one',
    'set:oc_one:session-one',
    'send:oc_one:答案:第二问',
  ])
})

test('serializes messages per chat and lets the next message use the saved session', { timeout: 5000 }, async () => {
  const { sessions } = memorySessions()
  const asks: Array<{ text: string; sessionId: string | undefined }> = []
  let releaseFirst!: () => void
  let markFirstStarted!: () => void
  const firstStarted = new Promise<void>((resolve) => {
    markFirstStarted = resolve
  })
  let nextSession = 0
  const ask: Ask = async (text, sessionId) => {
    asks.push({ text, sessionId })
    if (text === '第一条') {
      markFirstStarted()
      await new Promise<void>((resolve) => {
        releaseFirst = resolve
      })
    }
    return { text: `回复:${text}`, sessionId: sessionId ?? `session-${++nextSession}` }
  }
  const handler = createDshHandler({ ask, sessions })
  const sent: string[] = []
  const sendText: SendText = async (_chatId, text) => {
    sent.push(text)
  }

  const first = handler(incoming('oc_one', '第一条'), sendText)
  const second = handler(incoming('oc_one', '第二条'), sendText)
  await firstStarted
  assert.deepEqual(asks, [{ text: '第一条', sessionId: undefined }])

  releaseFirst()
  await Promise.all([first, second])

  assert.deepEqual(asks, [
    { text: '第一条', sessionId: undefined },
    { text: '第二条', sessionId: 'session-1' },
  ])
  assert.deepEqual(sent, ['回复:第一条', '回复:第二条'])
})

test('orders /new behind the active turn and starts a fresh session afterwards', { timeout: 5000 }, async () => {
  const { sessions, values, events } = memorySessions()
  let releaseFirst!: () => void
  let markFirstStarted!: () => void
  const firstStarted = new Promise<void>((resolve) => {
    markFirstStarted = resolve
  })
  const asks: Array<{ text: string; sessionId: string | undefined }> = []
  let nextSession = 0
  const ask: Ask = async (text, sessionId) => {
    asks.push({ text, sessionId })
    events.push(`ask:${text}:${sessionId ?? 'new'}`)
    if (text === '旧话题') {
      markFirstStarted()
      await new Promise<void>((resolve) => {
        releaseFirst = resolve
      })
    }
    return { text: `回复:${text}`, sessionId: sessionId ?? `session-${++nextSession}` }
  }
  const handler = createDshHandler({ ask, sessions })
  const sent: string[] = []
  const sendText: SendText = async (_chatId, text) => {
    events.push(`send:${text}`)
    sent.push(text)
  }

  const first = handler(incoming('oc_one', '旧话题'), sendText)
  const reset = handler(incoming('oc_one', ' /new \n'), sendText)
  const fresh = handler(incoming('oc_one', '新话题'), sendText)
  await firstStarted
  assert.deepEqual(asks, [{ text: '旧话题', sessionId: undefined }])

  releaseFirst()
  await Promise.all([first, reset, fresh])

  assert.deepEqual(asks, [
    { text: '旧话题', sessionId: undefined },
    { text: '新话题', sessionId: undefined },
  ])
  assert.deepEqual(sent, ['回复:旧话题', '已开启新对话', '回复:新话题'])
  assert.equal(values.get('oc_one'), 'session-2')
  assert.deepEqual(
    events.filter((event) => event.startsWith('clear:') || event.startsWith('ask:') || event.startsWith('send:')),
    [
      'ask:旧话题:new',
      'send:回复:旧话题',
      'clear:oc_one',
      'send:已开启新对话',
      'ask:新话题:new',
      'send:回复:新话题',
    ],
  )
})

test('does not treat a longer /new text as the reset command', async () => {
  const { sessions } = memorySessions({ oc_one: 'session-old' })
  const calls: Array<string | undefined> = []
  const ask: Ask = async (_text, sessionId) => {
    calls.push(sessionId)
    return { text: '正常回复', sessionId: sessionId ?? 'unexpected' }
  }
  const handler = createDshHandler({ ask, sessions })

  await handler(incoming('oc_one', '/new 请继续'), async () => {})

  assert.deepEqual(calls, ['session-old'])
})

test('keeps the old mapping on model failure and returns only a safe retry hint', async () => {
  const { sessions, values } = memorySessions({ oc_one: 'session-old' })
  const logLines: string[] = []
  let attempts = 0
  const seenSessionIds: Array<string | undefined> = []
  const ask: Ask = async (_text, sessionId) => {
    seenSessionIds.push(sessionId)
    attempts += 1
    if (attempts === 1) throw new DshError('timeout')
    return { text: '重试成功', sessionId: 'session-old' }
  }
  const handler = createDshHandler({
    ask,
    sessions,
    logger: {
      info: (line) => logLines.push(line),
      warn: (line) => logLines.push(line),
      error: (line) => logLines.push(line),
    },
  })
  const sent: string[] = []

  await handler(incoming('oc_one', '会超时'), async (_chat, text) => {
    sent.push(text)
  })

  assert.equal(attempts, 1)
  assert.equal(values.get('oc_one'), 'session-old')
  assert.equal(sent.length, 1)
  assert.match(sent[0] ?? '', /重试/)
  assert.match(sent[0] ?? '', /\/new/)
  assert.doesNotMatch(sent[0] ?? '', /DSH 调用超时/)
  assert.ok(logLines.some((line) => line.includes('DshError:timeout')))
  assert.doesNotMatch(logLines.join('\n'), /会超时/)

  await handler(incoming('oc_one', '再来一次'), async (_chat, text) => {
    sent.push(text)
  })
  assert.equal(attempts, 2)
  assert.equal(sent.at(-1), '重试成功')
  assert.deepEqual(seenSessionIds, ['session-old', 'session-old'])
})

test('does not leak unexpected error details to the user', async () => {
  const { sessions } = memorySessions({ oc_one: 'session-old' })
  const handler = createDshHandler({
    ask: async () => {
      throw new Error('secret-stack-token-and-prompt')
    },
    sessions,
  })
  const sent: string[] = []

  await handler(incoming('oc_one', '你好'), async (_chat, text) => {
    sent.push(text)
  })

  assert.equal(sent.length, 1)
  assert.doesNotMatch(sent[0] ?? '', /secret-stack-token|prompt|Error:/)
  assert.match(sent[0] ?? '', /重试/)
})

test('does not call DSH when reading sessions fails and gives the recovery hint', async () => {
  const sessions: Sessions = {
    async get() {
      throw new SessionFileError('/tmp/bot-home/sessions.json')
    },
    async set() {},
    async clear() {},
  }
  let asked = 0
  const handler = createDshHandler({
    ask: async () => {
      asked += 1
      return { text: 'should not happen', sessionId: 'session-x' }
    },
    sessions,
  })
  const sent: string[] = []

  await handler(incoming('oc_one', '你好'), async (_chat, text) => {
    sent.push(text)
  })

  assert.equal(asked, 0)
  assert.equal(sent.length, 1)
  assert.match(sent[0] ?? '', /sessions\.json/)
  assert.match(sent[0] ?? '', /备份/)
  assert.match(sent[0] ?? '', /移走/)
})

test('does not resend the answer or retry the model when saving the mapping fails', async () => {
  const values = new Map<string, string>([['oc_one', 'session-old']])
  const sessions: Sessions = {
    async get(chatId) {
      return values.get(chatId)
    },
    async set() {
      throw new Error('private-disk-error')
    },
    async clear() {},
  }
  let asked = 0
  const handler = createDshHandler({
    ask: async () => {
      asked += 1
      return { text: 'private-model-answer', sessionId: 'session-new' }
    },
    sessions,
  })
  const sent: string[] = []

  await handler(incoming('oc_one', '你好'), async (_chat, text) => {
    sent.push(text)
  })

  assert.equal(asked, 1)
  assert.equal(values.get('oc_one'), 'session-old')
  assert.equal(sent.length, 1)
  assert.doesNotMatch(sent[0] ?? '', /private-model-answer|private-disk-error/)
  assert.match(sent[0] ?? '', /保存/)
  assert.match(sent[0] ?? '', /续聊可能/)
})

test('propagates a delivery failure after saving without running the model again', async () => {
  const { sessions, values, events } = memorySessions()
  let asked = 0
  const handler = createDshHandler({
    ask: async () => {
      asked += 1
      return { text: '答案', sessionId: 'session-saved' }
    },
    sessions,
  })
  let sends = 0
  const sendText: SendText = async () => {
    sends += 1
    throw new Error('delivery-failed')
  }

  await assert.rejects(() => handler(incoming('oc_one', '你好'), sendText), /delivery-failed/)

  assert.equal(asked, 1)
  assert.equal(sends, 1)
  assert.equal(values.get('oc_one'), 'session-saved')
  assert.ok(events.includes('set:oc_one:session-saved'))
})

test('continues a chat after a new runtime instance loads the same Bot Home', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mylulu-runtime-'))
  try {
    const file = path.join(directory, 'sessions.json')
    const first = createDshHandler({
      ask: async () => ({ text: '第一次', sessionId: 'session-persisted' }),
      sessions: createSessionStore(file),
    })
    await first(incoming('oc_one', '第一问'), async () => {})

    const seen: Array<string | undefined> = []
    const second = createDshHandler({
      ask: async (_text, sessionId) => {
        seen.push(sessionId)
        return { text: '重启后回答', sessionId: sessionId ?? 'unexpected' }
      },
      sessions: createSessionStore(file),
    })
    const sent: string[] = []
    await second(incoming('oc_one', '重启后追问'), async (_chat, text) => {
      sent.push(text)
    })

    assert.deepEqual(seen, ['session-persisted'])
    assert.deepEqual(sent, ['重启后回答'])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('allows different chats to run concurrently while preserving each chat order', { timeout: 5000 }, async () => {
  const { sessions } = memorySessions()
  const started: string[] = []
  const gates = new Map<string, () => void>()
  const ask: Ask = async (text) => {
    started.push(text)
    await new Promise<void>((resolve) => gates.set(text, resolve))
    return { text: `回复:${text}`, sessionId: `session-${text}` }
  }
  const handler = createDshHandler({ ask, sessions })
  const sendText: SendText = async () => {}

  const first = handler(incoming('oc_a', 'A'), sendText)
  const second = handler(incoming('oc_b', 'B'), sendText)
  while (started.length < 2) await new Promise<void>((resolve) => setImmediate(resolve))
  assert.deepEqual(started, ['A', 'B'])
  gates.get('B')?.()
  gates.get('A')?.()
  await Promise.all([first, second])
})
