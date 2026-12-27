import assert from 'node:assert/strict'
import test from 'node:test'

import {
  FeishuApiError,
  createFeishuTextSender,
  type FeishuSendApi,
  type FeishuSendRequest,
} from '../src/channels/feishu.js'

test('sends serialized text to the original chat and checks code 0', async () => {
  const requests: FeishuSendRequest[] = []
  const api: FeishuSendApi = {
    im: {
      message: {
        create: async (payload) => {
          requests.push(payload)
          return { code: 0, msg: 'success' }
        },
      },
    },
  }
  const sendText = createFeishuTextSender(api)

  await sendText('oc_example', '你好，\n"引号"')

  assert.equal(requests.length, 1)
  assert.equal(requests[0]?.params.receive_id_type, 'chat_id')
  assert.equal(requests[0]?.data.receive_id, 'oc_example')
  assert.equal(requests[0]?.data.msg_type, 'text')
  assert.equal(JSON.parse(requests[0]?.data.content ?? 'null').text, '你好，\n"引号"')
})

test('rejects a non-zero Feishu business code without leaking reply text', async () => {
  const replyText = 'sensitive-reply-text'
  const api: FeishuSendApi = {
    im: {
      message: {
        create: async () => ({ code: 99991663, msg: 'permission denied' }),
      },
    },
  }
  const sendText = createFeishuTextSender(api)

  await assert.rejects(
    () => sendText('oc_example', replyText),
    (error: unknown) => {
      assert.ok(error instanceof FeishuApiError)
      assert.equal(error.code, 99991663)
      assert.match(error.message, /99991663/)
      assert.doesNotMatch(error.message, new RegExp(replyText))
      return true
    },
  )
})

test('rejects a response without a business success code', async () => {
  const api: FeishuSendApi = {
    im: {
      message: {
        create: async () => ({}),
      },
    },
  }

  await assert.rejects(() => createFeishuTextSender(api)('oc_example', 'hello'), FeishuApiError)
})
