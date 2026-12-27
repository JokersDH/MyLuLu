import assert from 'node:assert/strict'
import test from 'node:test'

import {
  FeishuApiError,
  RecentMessageIds,
  dispatchMessageEvent,
  parseMessageEvent,
  type Incoming,
} from '../src/channels/feishu.js'

function messageEvent(overrides: {
  senderType?: string
  chatType?: string
  messageType?: string
  content?: string
} = {}) {
  return {
    sender: { sender_type: overrides.senderType ?? 'user' },
    message: {
      message_id: 'om_example',
      chat_id: 'oc_example',
      chat_type: overrides.chatType ?? 'p2p',
      message_type: overrides.messageType ?? 'text',
      content: overrides.content ?? JSON.stringify({ text: '你好' }),
    },
  }
}

test('accepts a user private text message and preserves the text', () => {
  const text = '第一行\n第二行 "引号"'
  const result = parseMessageEvent(messageEvent({ content: JSON.stringify({ text }) }))

  assert.deepEqual(result, {
    accepted: true,
    message: { chatId: 'oc_example', messageId: 'om_example', text },
  })
})

test('ignores group messages, non-text messages, robot senders and blank text', () => {
  const cases = [
    messageEvent({ chatType: 'group' }),
    messageEvent({ messageType: 'image', content: JSON.stringify({ image_key: 'img_example' }) }),
    messageEvent({ senderType: 'app' }),
    messageEvent({ content: JSON.stringify({ text: ' \n\t ' }) }),
  ]

  for (const event of cases) {
    assert.equal(parseMessageEvent(event).accepted, false)
  }
})

test('rejects malformed content or missing fields without revealing their values', () => {
  const secretText = 'private-content-that-must-not-leak'
  const malformed = [
    messageEvent({ content: `{"text": ${secretText}}` }),
    messageEvent({ content: JSON.stringify({ text: 42 }) }),
    { sender: {}, message: {} },
    null,
  ]

  for (const event of malformed) {
    const result = parseMessageEvent(event)
    assert.equal(result.accepted, false)
    assert.doesNotMatch(JSON.stringify(result), new RegExp(secretText))
  }
})

async function settle(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve))
}

test('deduplicates one message ID before scheduling async work', async () => {
  const seen = new RecentMessageIds(10)
  const errors: unknown[] = []
  let calls = 0
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let received: Incoming | undefined
  const options = {
    seen,
    sendText: async () => {},
    onError: (error: unknown) => errors.push(error),
    onMessage: async (message: Incoming) => {
      calls += 1
      received = message
      await gate
    },
  }

  const event = messageEvent()
  assert.equal(dispatchMessageEvent(event, options).accepted, true)
  dispatchMessageEvent(event, options)
  assert.equal(calls, 0)

  await settle()
  assert.equal(calls, 1)
  assert.equal(received?.chatId, 'oc_example')
  release()
  await settle()
  assert.deepEqual(errors, [])
})

test('accepts different IDs with identical text', async () => {
  const seen = new RecentMessageIds(10)
  const received: Incoming[] = []
  const options = {
    seen,
    sendText: async () => {},
    onMessage: async (message: Incoming) => {
      received.push(message)
    },
  }
  const first = messageEvent()
  const second = {
    ...messageEvent(),
    message: { ...messageEvent().message, message_id: 'om_second' },
  }

  dispatchMessageEvent(first, options)
  dispatchMessageEvent(second, options)
  await settle()

  assert.deepEqual(
    received.map((message) => message.messageId),
    ['om_example', 'om_second'],
  )
})

test('reports handler failures safely and keeps processing later messages', async () => {
  const seen = new RecentMessageIds(10)
  const logLines: string[] = []
  let calls = 0
  let reportFailure!: () => void
  const failureReported = new Promise<void>((resolve) => {
    reportFailure = resolve
  })
  let finishSuccess!: () => void
  const successHandled = new Promise<void>((resolve) => {
    finishSuccess = resolve
  })
  const options = {
    seen,
    sendText: async () => {},
    logger: {
      info: (line: string) => logLines.push(line),
      warn: (line: string) => logLines.push(line),
      error: (line: string) => {
        logLines.push(line)
        reportFailure()
      },
    },
    onMessage: async () => {
      calls += 1
      if (calls === 1) throw new Error('private-message-content')
      finishSuccess()
    },
  }

  dispatchMessageEvent(messageEvent(), options)
  await failureReported
  assert.equal(calls, 1)
  assert.ok(logLines.some((line) => line.includes('处理消息失败')))
  assert.doesNotMatch(logLines.join('\n'), /private-message-content/)

  const next = {
    ...messageEvent(),
    message: { ...messageEvent().message, message_id: 'om_next' },
  }
  dispatchMessageEvent(next, options)
  await successHandled
  assert.equal(calls, 2)
})

test('keeps only the most recent message IDs', () => {
  const seen = new RecentMessageIds(2)

  assert.equal(seen.accept('one'), true)
  assert.equal(seen.accept('two'), true)
  assert.equal(seen.accept('one'), false)
  assert.equal(seen.accept('three'), true)
  assert.equal(seen.accept('one'), true)
})

test('logs only a safe Feishu business code when delivery fails', async () => {
  const lines: string[] = []
  let reportFailure!: () => void
  const failed = new Promise<void>((resolve) => {
    reportFailure = resolve
  })

  dispatchMessageEvent(messageEvent(), {
    seen: new RecentMessageIds(),
    sendText: async () => {},
    logger: {
      info: (line: string) => lines.push(line),
      warn: (line: string) => lines.push(line),
      error: (line: string) => {
        lines.push(line)
        reportFailure()
      },
    },
    onMessage: async () => {
      throw new FeishuApiError(99991663)
    },
  })
  await failed

  assert.ok(lines.some((line) => line.includes('FeishuApiError:99991663')))
  assert.doesNotMatch(lines.join('\n'), /permission denied/)
})
