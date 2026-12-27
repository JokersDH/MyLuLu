import assert from 'node:assert/strict'
import test from 'node:test'

import { ECHO_REPLY, createEchoHandler } from '../src/runtime/bot.js'

test('echo mode replies with the fixed text to the same chat', async () => {
  const sent: Array<[string, string]> = []
  const handler = createEchoHandler()

  await handler(
    { chatId: 'oc_example', messageId: 'om_example', text: '随便说说' },
    async (chatId, text) => {
      sent.push([chatId, text])
    },
  )

  assert.deepEqual(sent, [['oc_example', ECHO_REPLY]])
  assert.equal(ECHO_REPLY, '收到你的消息啦！')
})
