import assert from 'node:assert/strict'
import test from 'node:test'

import { createFeishuChannel } from '../src/channels/feishu.js'

test('rejects an invalid Feishu App ID before opening a connection', () => {
  assert.throws(
    () =>
      createFeishuChannel(
        { appId: 'bad-app-id-secret-value', appSecret: 'app-secret-value' },
        async () => {},
      ),
    (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.match(error.message, /FEISHU_APP_ID/)
      assert.doesNotMatch(error.message, /bad-app-id-secret-value|app-secret-value/)
      return true
    },
  )
})
