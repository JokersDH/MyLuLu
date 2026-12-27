import assert from 'node:assert/strict'
import test from 'node:test'

import {
  RecentMessageIds,
  dispatchMessageEvent,
} from '../src/channels/feishu.js'
import { createDshHandler } from '../src/runtime/bot.js'

function event(messageId: string, text: string) {
  return {
    sender: { sender_type: 'user' },
    message: {
      message_id: messageId,
      chat_id: 'oc_integration',
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text }),
    },
  }
}

async function until(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('timed out waiting for integration result')
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

test('dispatcher-to-runtime path deduplicates, orders, persists and resets', { timeout: 5000 }, async () => {
  const values = new Map<string, string>()
  const sessions = {
    async get(chatId: string) {
      return values.get(chatId)
    },
    async set(chatId: string, sessionId: string) {
      values.set(chatId, sessionId)
    },
    async clear(chatId: string) {
      values.delete(chatId)
    },
  }
  const askCalls: Array<{ text: string; sessionId: string | undefined }> = []
  let nextSession = 0
  const handler = createDshHandler({
    sessions,
    ask: async (text, sessionId) => {
      askCalls.push({ text, sessionId })
      return { text: `回复:${text}`, sessionId: sessionId ?? `session-${++nextSession}` }
    },
  })
  const sent: string[] = []
  const options = {
    onMessage: handler,
    sendText: async (_chatId: string, text: string) => {
      sent.push(text)
    },
    seen: new RecentMessageIds(),
  }

  const first = event('om_first', '第一问')
  dispatchMessageEvent(first, options)
  dispatchMessageEvent(first, options)
  await until(() => sent.length === 1)
  assert.deepEqual(askCalls, [{ text: '第一问', sessionId: undefined }])
  assert.equal(values.get('oc_integration'), 'session-1')

  dispatchMessageEvent(event('om_second', '第二问'), options)
  await until(() => sent.length === 2)
  assert.deepEqual(askCalls[1], { text: '第二问', sessionId: 'session-1' })

  dispatchMessageEvent(event('om_third', ' /new '), options)
  await until(() => sent.length === 3)
  assert.equal(askCalls.length, 2)
  assert.equal(sent[2], '已开启新对话')
  assert.equal(values.has('oc_integration'), false)

  dispatchMessageEvent(event('om_fourth', '第三问'), options)
  await until(() => sent.length === 4)
  assert.deepEqual(askCalls[2], { text: '第三问', sessionId: undefined })
  assert.equal(values.get('oc_integration'), 'session-2')
  assert.deepEqual(sent, ['回复:第一问', '回复:第二问', '已开启新对话', '回复:第三问'])
})
