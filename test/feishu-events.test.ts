import assert from 'node:assert/strict'
import test from 'node:test'
import * as lark from '@larksuiteoapi/node-sdk'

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

test('ignores unmentioned group messages, unsupported message types, robot senders and blank text', () => {
  const cases = [
    messageEvent({ chatType: 'group' }),
    messageEvent({ messageType: 'audio', content: JSON.stringify({ file_key: 'audio_example' }) }),
    messageEvent({ senderType: 'app' }),
    messageEvent({ content: JSON.stringify({ text: ' \n\t ' }) }),
  ]

  for (const event of cases) {
    assert.equal(parseMessageEvent(event).accepted, false)
  }
})

test('accepts group messages only when the bot open_id is explicitly mentioned, and removes its mention key', () => {
  const event = {
    sender: { sender_type: 'user' },
    message: {
      message_id: 'om_group',
      chat_id: 'oc_group',
      chat_type: 'group',
      message_type: 'text',
      thread_id: 'omt_thread_a',
      content: JSON.stringify({ text: '@_user_1 大家好' }),
      mentions: [
        { key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'MyLuLu' },
        { key: '@_all', id: { open_id: 'ou_bot' }, name: '所有人' },
      ],
    },
  }
  assert.deepEqual(parseMessageEvent(event, { botOpenId: 'ou_bot' }), {
    accepted: true,
    message: {
      chatId: 'oc_group',
      messageId: 'om_group',
      text: '大家好',
      chatType: 'group',
      threadId: 'omt_thread_a',
    },
  })
  assert.deepEqual(parseMessageEvent(event), { accepted: false, reason: 'not-mentioned' })
  assert.deepEqual(parseMessageEvent(event, { botOpenId: 'ou_other' }), {
    accepted: false,
    reason: 'not-mentioned',
  })
})

test('accepts image and file messages as attachment references without inventing caption text', () => {
  assert.deepEqual(
    parseMessageEvent(
      messageEvent({
        messageType: 'image',
        content: JSON.stringify({ image_key: 'img_example' }),
      }),
    ),
    {
      accepted: true,
      message: { chatId: 'oc_example', messageId: 'om_example', text: '' },
      attachments: [{ kind: 'image', fileKey: 'img_example' }],
    },
  )
  assert.deepEqual(
    parseMessageEvent(
      messageEvent({
        messageType: 'file',
        content: JSON.stringify({ file_key: 'file_example', file_name: 'notes.txt' }),
      }),
    ),
    {
      accepted: true,
      message: { chatId: 'oc_example', messageId: 'om_example', text: '' },
      attachments: [
        { kind: 'file', fileKey: 'file_example', fileName: 'notes.txt' },
      ],
    },
  )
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

test('Feishu SDK im.message.receive_v1 group payloads keep mentions, thread, and text for parsing', async () => {
  let received: unknown
  const dispatcher = new lark.EventDispatcher({ loggerLevel: lark.LoggerLevel.warn })
  dispatcher.register({
    'im.message.receive_v1': async (data: unknown) => {
      received = data
    },
  })
  await dispatcher.invoke(
    {
      schema: '2.0',
      header: { event_type: 'im.message.receive_v1' },
      event: {
        sender: { sender_type: 'user' },
        message: {
          message_id: 'om_sdk_group',
          chat_id: 'oc_group',
          chat_type: 'group',
          thread_id: 'omt_sdk',
          message_type: 'text',
          content: JSON.stringify({ text: '@_user_1 你好' }),
          mentions: [
            {
              key: '@_user_1',
              id: { open_id: 'ou_bot' },
              name: 'MyLuLu',
            },
          ],
        },
      },
    },
    { needCheck: false },
  )

  assert.deepEqual(parseMessageEvent(received, { botOpenId: 'ou_bot' }), {
    accepted: true,
    message: {
      chatId: 'oc_group',
      messageId: 'om_sdk_group',
      text: '你好',
      chatType: 'group',
      threadId: 'omt_sdk',
    },
  })
})
