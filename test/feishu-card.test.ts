import assert from 'node:assert/strict'
import test from 'node:test'
import * as lark from '@larksuiteoapi/node-sdk'

import {
  FeishuApiError,
  createFeishuCardSender,
  type FeishuCardApi,
  type FeishuCardPatchRequest,
  type FeishuCardSendRequest,
} from '../src/channels/feishu.js'
import { parseTaskCardAction } from '../src/runtime/task-card.js'

test('sends interactive cards and updates the same message through the Feishu API', async () => {
  const createRequests: FeishuCardSendRequest[] = []
  const patchRequests: FeishuCardPatchRequest[] = []
  const api: FeishuCardApi = {
    im: {
      message: {
        async create(payload) {
          createRequests.push(payload)
          return { code: 0, msg: 'success', data: { message_id: 'om_card_1' } }
        },
        async patch(payload) {
          patchRequests.push(payload)
          return { code: 0, msg: 'success' }
        },
      },
    },
  }
  const sender = createFeishuCardSender(api)
  const firstCard = { config: { update_multi: true }, elements: [] }
  const nextCard = { config: { update_multi: true }, elements: [{ tag: 'markdown' }] }

  const messageId = await sender.sendCard('oc_example', firstCard)
  assert.equal(messageId, 'om_card_1')
  assert.equal(createRequests.length, 1)
  assert.equal(createRequests[0]?.params.receive_id_type, 'chat_id')
  assert.equal(createRequests[0]?.data.receive_id, 'oc_example')
  assert.equal(createRequests[0]?.data.msg_type, 'interactive')
  assert.deepEqual(JSON.parse(createRequests[0]?.data.content ?? 'null'), firstCard)

  await sender.updateCard(messageId, nextCard)
  assert.equal(patchRequests.length, 1)
  assert.equal(patchRequests[0]?.path.message_id, 'om_card_1')
  assert.deepEqual(JSON.parse(patchRequests[0]?.data.content ?? 'null'), nextCard)
})

test('rejects missing card ids and Feishu business errors without leaking card content', async () => {
  const secretCard = { secret: 'card-secret-content' }
  const missingId: FeishuCardApi = {
    im: {
      message: {
        async create() {
          return { code: 0 }
        },
        async patch() {
          return { code: 0 }
        },
      },
    },
  }
  await assert.rejects(
    () => createFeishuCardSender(missingId).sendCard('oc_example', secretCard),
    (error: unknown) => {
      assert.ok(error instanceof FeishuApiError)
      assert.doesNotMatch(error.message, /card-secret-content/)
      return true
    },
  )

  const failedSend: FeishuCardApi = {
    im: {
      message: {
        async create() {
          return { code: 99991663, msg: 'permission denied' }
        },
        async patch() {
          return { code: 99991664, msg: 'patch failed' }
        },
      },
    },
  }
  const sender = createFeishuCardSender(failedSend)
  await assert.rejects(
    () => sender.sendCard('oc_example', secretCard),
    (error: unknown) => {
      assert.ok(error instanceof FeishuApiError)
      assert.equal(error.code, 99991663)
      assert.doesNotMatch(error.message, /card-secret-content/)
      return true
    },
  )
  await assert.rejects(
    () => sender.updateCard('om_card_1', secretCard),
    (error: unknown) => {
      assert.ok(error instanceof FeishuApiError)
      assert.equal(error.code, 99991664)
      return true
    },
  )
})

test('Feishu SDK card.action.trigger payloads preserve button values and chat context', async () => {
  let received: unknown
  const dispatcher = new lark.EventDispatcher({ loggerLevel: lark.LoggerLevel.warn })
  dispatcher.register({
    'card.action.trigger': async (data: unknown) => {
      received = data
      return { toast: { type: 'success', content: 'ok' } }
    },
  })

  const response = await dispatcher.invoke(
    {
      schema: '2.0',
      header: { event_type: 'card.action.trigger' },
      event: {
        operator: { open_id: 'ou_user' },
        action: {
          tag: 'button',
          value: {
            op: 'result',
            taskId: 'task-card-1',
            chatId: 'oc_chat',
            threadId: 'omt_thread',
          },
        },
        context: {
          open_message_id: 'om_card',
          open_chat_id: 'oc_chat',
        },
      },
    },
    { needCheck: false },
  )

  assert.deepEqual(parseTaskCardAction(received), {
    op: 'result',
    taskId: 'task-card-1',
    chatId: 'oc_chat',
    threadId: 'omt_thread',
  })
  assert.deepEqual(response, { toast: { type: 'success', content: 'ok' } })
})
