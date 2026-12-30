import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import type {
  ChannelLogger,
  FeishuChannel,
} from '../src/channels/feishu.js'
import type { FeishuCredentials } from '../src/config.js'
import {
  runChannel,
  type AsyncIncomingHandler,
  type ChannelFactory,
  type SignalSource,
} from '../src/index.js'

const credentials: FeishuCredentials = {
  appId: 'cli_0123456789abcdef',
  appSecret: 'test-only',
}
const logger: ChannelLogger = { info: () => {}, warn: () => {}, error: () => {} }

async function waitFor<T>(
  read: () => T | undefined,
  timeoutMs = 8_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = read()
    if (value !== undefined) return value
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
  }
  throw new Error('timed out waiting for Outbox integration state')
}

test('runChannel sends ordinary replies through the durable Outbox and resumes a pending reply after restart', { timeout: 15_000 }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mylulu-outbox-run-'))
  const outboxFilePath = path.join(directory, 'outbox.json')
  try {
    let wrappedHandler: AsyncIncomingHandler | undefined
    let attached!: () => void
    const attachedPromise = new Promise<void>((resolve) => {
      attached = resolve
    })
    let firstAttempt = 0
    const failedAttempts: string[] = []
    const channel: FeishuChannel = {
      sendText: async (_chatId, text) => {
        firstAttempt += 1
        if (firstAttempt === 1) {
          failedAttempts.push(text)
          const error = new Error('socket reset while Feishu was reconnecting') as Error & {
            code?: string
          }
          error.code = 'ECONNRESET'
          throw error
        }
      },
      start: async () => {},
      close: () => {},
    }
    const firstHandler: AsyncIncomingHandler = async (message, sendText) => {
      await sendText(message.chatId, 'REPLY_OK')
    }
    firstHandler.outboxFilePath = outboxFilePath
    firstHandler.shutdown = async () => {}
    firstHandler.attachTransport = async () => {
      attached()
    }
    const signals = new EventEmitter() as EventEmitter & SignalSource
    const factory: ChannelFactory = (_credentials, handler, _options) => {
      wrappedHandler = handler as AsyncIncomingHandler
      return channel
    }
    const firstRun = runChannel(credentials, firstHandler, 'dsh', logger, factory, signals)
    await attachedPromise
    assert.ok(wrappedHandler)
    await wrappedHandler(
      { chatId: 'oc_private', messageId: 'om_outbox_reply', text: '你好' },
      async () => {},
    )
    assert.deepEqual(failedAttempts, ['REPLY_OK'])
    const stored = JSON.parse(await readFile(outboxFilePath, 'utf8')) as {
      records?: Array<{ id: string; status: string; payload: { text?: string } }>
    }
    const records = Array.isArray(stored)
      ? stored
      : stored.records ?? []
    const pending = records.find((record) =>
      record.id.includes('reply:om_outbox_reply:1'),
    )
    assert.ok(pending, 'ordinary reply must be persisted in the Outbox')
    assert.equal(pending.status, 'pending')
    assert.equal(pending.payload.text, 'REPLY_OK')

    signals.emit('SIGTERM')
    await firstRun
    // Let the retry backoff become due, then restart with a healthy channel.
    await new Promise<void>((resolve) => setTimeout(resolve, 1_100))

    const delivered: string[] = []
    let secondAttached!: () => void
    const secondAttachedPromise = new Promise<void>((resolve) => {
      secondAttached = resolve
    })
    const secondChannel: FeishuChannel = {
      sendText: async (_chatId, text) => {
        delivered.push(text)
      },
      start: async () => {},
      close: () => {},
    }
    const secondHandler: AsyncIncomingHandler = async () => {}
    secondHandler.outboxFilePath = outboxFilePath
    secondHandler.shutdown = async () => {}
    secondHandler.attachTransport = async () => {
      secondAttached()
    }
    const secondSignals = new EventEmitter() as EventEmitter & SignalSource
    const secondRun = runChannel(
      credentials,
      secondHandler,
      'dsh',
      logger,
      () => secondChannel,
      secondSignals,
    )
    await secondAttachedPromise
    await waitFor(() => (delivered.includes('REPLY_OK') ? true : undefined))
    assert.deepEqual(delivered, ['REPLY_OK'])
    const reloaded = JSON.parse(await readFile(outboxFilePath, 'utf8')) as {
      records?: Array<{ status: string }>
    }
    const after = Array.isArray(reloaded) ? reloaded : reloaded.records ?? []
    assert.equal(after.filter((record) => record.status === 'delivered').length, 1)
    secondSignals.emit('SIGTERM')
    await secondRun
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
