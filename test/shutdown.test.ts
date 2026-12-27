import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'

import {
  RecentMessageIds,
  dispatchMessageEvent,
  type ChannelLogger,
  type FeishuChannel,
  type FeishuChannelOptions,
  type IncomingHandler,
  type SendText,
} from '../src/channels/feishu.js'
import type { FeishuCredentials } from '../src/config.js'
import { runChannel, type ChannelFactory, type SignalSource } from '../src/index.js'
import { createDshHandler } from '../src/runtime/bot.js'

const credentials: FeishuCredentials = {
  appId: 'cli_0123456789abcdef',
  appSecret: 'test-only',
}

const logger: ChannelLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
}

const event = {
  sender: { sender_type: 'user' },
  message: {
    message_id: 'om_shutdown',
    chat_id: 'oc_shutdown',
    chat_type: 'p2p',
    message_type: 'text',
    content: JSON.stringify({ text: '慢问题' }),
  },
}

test('SIGTERM stops ingress and waits for the accepted DSH reply task before exiting', { timeout: 5000 }, async () => {
  let onMessage: IncomingHandler | undefined
  let channelOptions: FeishuChannelOptions | undefined
  let closeCalls = 0
  const channel: FeishuChannel = {
    sendText: async () => {},
    start: async () => {},
    close: () => {
      closeCalls += 1
    },
  }
  const channelFactory: ChannelFactory = (_credentials, handler, options) => {
    onMessage = handler
    channelOptions = options
    return channel
  }

  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let askCalls = 0
  const sent: Array<[string, string]> = []
  const handler = createDshHandler({
    sessions: {
      async get() {
        return undefined
      },
      async set() {},
      async clear() {},
    },
    ask: async () => {
      askCalls += 1
      await gate
      return { text: '慢回答', sessionId: 'session-one' }
    },
  })
  const sendText: SendText = async (chatId, text) => {
    sent.push([chatId, text])
  }
  const signals = new EventEmitter() as EventEmitter & SignalSource

  const running = runChannel(credentials, handler, 'dsh', logger, channelFactory, signals)
  assert.ok(onMessage, 'channel factory should receive a handler immediately')
  assert.ok(channelOptions?.onTask, 'channel should expose accepted tasks to the entry point')

  const dispatched = dispatchMessageEvent(event, {
    onMessage,
    sendText,
    seen: new RecentMessageIds(),
    logger,
  })
  assert.equal(dispatched.accepted, true)
  assert.ok(dispatched.task, 'dispatch should expose the task immediately')
  channelOptions.onTask(dispatched.task)

  let exited = false
  void running.then(
    () => {
      exited = true
    },
    () => {
      exited = true
    },
  )

  signals.emit('SIGTERM')
  assert.equal(closeCalls, 1, 'signal handling must close ingress synchronously')
  assert.equal(exited, false, 'the entry point must not exit synchronously')
  await new Promise<void>((resolve) => setImmediate(resolve))

  assert.equal(closeCalls, 1, 'a repeated/existing close must not reopen ingress')
  assert.equal(askCalls, 1, 'the accepted message should have started DSH work')
  assert.deepEqual(sent, [], 'the DSH answer must not have been sent yet')
  assert.equal(exited, false, 'the entry point must wait while DSH is in flight')

  release()
  await running

  assert.deepEqual(sent, [['oc_shutdown', '慢回答']])
  assert.equal(exited, true)
})
