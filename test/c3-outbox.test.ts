import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmod, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

import {
  Outbox,
  OutboxFileError,
  classifyOutboxError,
  createOutboxTaskNotifier,
  createOutboxTransport,
  defaultBackoffMs,
  isChannelGoneError,
  isRetryableError,
  scheduleReceiptKey,
  ticketFinalKey,
  ticketProgressKey,
  ticketStartedKey,
  type OutboxErrorCategory,
  type OutboxRecord,
  type OutboxTarget,
  type OutboxTransport,
} from '../src/runtime/outbox.js'
import type { TaskCard, TaskTransport } from '../src/runtime/task-card.js'
import type { WorkerTask } from '../src/workers/types.js'

const execFileAsync = promisify(execFile)
const FIXED_START = '2026-12-30T00:00:00.000Z'

function createClock(start = FIXED_START): {
  now: () => Date
  advance: (ms: number) => void
  iso: () => string
} {
  let current = new Date(start).getTime()
  return {
    now: () => new Date(current),
    advance: (ms: number) => {
      current += ms
    },
    iso: () => new Date(current).toISOString(),
  }
}

interface TestOutboxOptions {
  now?: () => Date
  backoff?: (attempt: number, error: unknown, record: OutboxRecord) => number
  retryable?: (error: unknown) => boolean
  channelGone?: (error: unknown) => boolean
  classifyError?: (error: unknown) => OutboxErrorCategory
  maxAttempts?: number
  pollIntervalMs?: number
}

function createOutbox(
  directory: string,
  transport: OutboxTransport,
  options: TestOutboxOptions = {},
  filename = 'outbox.json',
): Outbox {
  return new Outbox({
    filePath: path.join(directory, 'bot-home', filename),
    transport,
    ...options,
  })
}

async function withTemp(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mylulu-outbox-'))
  try {
    await run(directory)
  } finally {
    await chmod(directory, 0o700).catch(() => undefined)
    await rm(directory, { recursive: true, force: true })
  }
}

type RecordedCall =
  | { method: 'text'; target: OutboxTarget; text: string; recordId: string }
  | { method: 'card'; target: OutboxTarget; card: TaskCard; recordId: string }
  | { method: 'update'; cardMessageId: string; card: TaskCard; recordId: string }

interface TestTransportOptions {
  onText?: (target: OutboxTarget, text: string, record: OutboxRecord) => Promise<void> | void
  onCard?: (target: OutboxTarget, card: TaskCard, record: OutboxRecord) => Promise<string> | string
  onUpdate?: (cardMessageId: string, card: TaskCard, record: OutboxRecord) => Promise<void> | void
  supportCard?: boolean
  supportUpdate?: boolean
}

function createTestTransport(options: TestTransportOptions = {}): {
  transport: OutboxTransport
  calls: RecordedCall[]
} {
  const calls: RecordedCall[] = []
  const transport: OutboxTransport = {
    async sendText(target, text, record) {
      calls.push({ method: 'text', target, text, recordId: record.id })
      await options.onText?.(target, text, record)
    },
    ...(options.supportCard === false
      ? {}
      : {
          async sendCard(target: OutboxTarget, card: TaskCard, record: OutboxRecord): Promise<string> {
            calls.push({ method: 'card', target, card, recordId: record.id })
            return options.onCard ? await options.onCard(target, card, record) : `om_card_${calls.length}`
          },
        }),
    ...(options.supportUpdate === false
      ? {}
      : {
          async updateCard(
            cardMessageId: string,
            card: TaskCard,
            record: OutboxRecord,
          ): Promise<void> {
            calls.push({ method: 'update', cardMessageId, card, recordId: record.id })
            await options.onUpdate?.(cardMessageId, card, record)
          },
        }),
  }
  return { transport, calls }
}

function failure(fields: Record<string, unknown>, message = 'send failed'): Error {
  return Object.assign(new Error(message), fields)
}

function networkError(message = 'socket hang up'): Error {
  return failure({ code: 'ECONNRESET' }, message)
}

function workerTask(overrides: Partial<WorkerTask> = {}): WorkerTask {
  return {
    id: 'task-1',
    chatId: 'oc_chat',
    projectPath: '/repo',
    worktreePath: '/worktrees/task-1',
    instruction: '检查项目',
    backend: 'dsh',
    status: 'running',
    createdAt: FIXED_START,
    ...overrides,
  }
}

async function waitFor(
  read: () => boolean | Promise<boolean>,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await read()) return
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('timed out waiting for outbox condition')
}

test('persists JSON records with stable IDs and owner-only permissions, then marks delivered', async () => {
  await withTemp(async (directory) => {
    const clock = createClock()
    const { transport, calls } = createTestTransport()
    const outbox = createOutbox(directory, transport, { now: clock.now })
    const filePath = path.join(directory, 'bot-home', 'outbox.json')

    const pending = await outbox.enqueueText({
      target: { chatId: 'oc_chat' },
      text: '你好',
      key: 'reply:chat-1:turn-1',
    })
    assert.equal(pending.id, 'outbox-reply:chat-1:turn-1')
    assert.equal(pending.kind, 'reply')
    assert.equal(pending.status, 'pending')
    assert.equal(pending.attempts, 0)
    assert.equal(pending.key, 'reply:chat-1:turn-1')
    assert.deepEqual(pending.payload, { mode: 'text', text: '你好' })
    assert.deepEqual(pending.target, { chatId: 'oc_chat' })
    assert.equal(pending.createdAt, FIXED_START)
    assert.equal(pending.updatedAt, FIXED_START)
    assert.equal(pending.nextAttemptAt, undefined)
    assert.equal(calls.length, 0)
    assert.equal((await stat(filePath)).mode & 0o777, 0o600)
    assert.deepEqual(
      (await readdir(path.dirname(filePath))).filter((name) => name.endsWith('.tmp')),
      [],
    )
    const stored = JSON.parse(await readFile(filePath, 'utf8')) as OutboxRecord[]
    assert.equal(stored.length, 1)
    assert.equal(stored[0]?.id, pending.id)
    assert.equal(stored[0]?.status, 'pending')
    assert.equal(stored[0]?.kind, 'reply')
    assert.deepEqual(stored[0]?.target, { chatId: 'oc_chat' })
    assert.deepEqual(stored[0]?.payload, { mode: 'text', text: '你好' })

    const delivered = await outbox.replyText({ chatId: 'oc_chat' }, '第二条')
    assert.equal(delivered.status, 'delivered')
    assert.equal(delivered.attempts, 1)
    assert.equal(delivered.deliveredVia, 'text')
    assert.equal(delivered.deliveredAt, FIXED_START)
    assert.match(delivered.id, /^outbox-/)
    assert.notEqual(delivered.id, pending.id)
    assert.equal(calls.length, 2)
    assert.deepEqual(calls[0], {
      method: 'text',
      target: { chatId: 'oc_chat' },
      text: '你好',
      recordId: pending.id,
    })
    assert.deepEqual(calls[1], {
      method: 'text',
      target: { chatId: 'oc_chat' },
      text: '第二条',
      recordId: delivered.id,
    })
    assert.equal((await outbox.get(pending.id))?.status, 'delivered')
    assert.equal((await outbox.get('reply:chat-1:turn-1'))?.id, pending.id)
    assert.equal((await stat(filePath)).mode & 0o777, 0o600)
    const storedAfter = JSON.parse(await readFile(filePath, 'utf8')) as OutboxRecord[]
    assert.equal(storedAfter.length, 2)
    assert.ok(storedAfter.every((record) => record.status === 'delivered'))
    assert.deepEqual(
      (await readdir(path.dirname(filePath))).filter((name) => name.endsWith('.tmp')),
      [],
    )
  })
})

test('caller keys make message IDs deterministic and duplicate enqueue is a no-op across reloads', async () => {
  await withTemp(async (directory) => {
    const clock = createClock()
    const first = createTestTransport()
    const outbox = createOutbox(directory, first.transport, { now: clock.now })
    const key = 'reply:chat-1:turn-7'
    const one = await outbox.replyText({ chatId: 'oc_chat' }, '只发送一次', { key })
    assert.equal(one.id, `outbox-${key}`)
    assert.equal(one.status, 'delivered')
    const duplicate = await outbox.replyText({ chatId: 'oc_chat' }, '重复内容不应覆盖', { key })
    assert.equal(duplicate.id, one.id)
    assert.equal(duplicate.payload.mode === 'text' ? duplicate.payload.text : '', '只发送一次')
    assert.equal(first.calls.length, 1)
    assert.equal((await outbox.list()).length, 1)

    const secondKey = 'reply:chat-1:turn-8'
    const [a, b] = await Promise.all([
      outbox.enqueueText({ target: { chatId: 'oc_chat' }, text: '并发一', key: secondKey }),
      outbox.enqueueText({ target: { chatId: 'oc_chat' }, text: '并发二', key: secondKey }),
    ])
    assert.equal(a.id, b.id)
    assert.equal((await outbox.list()).length, 2)
    await outbox.drain()
    assert.equal(first.calls.length, 2)

    const restartedTransport = createTestTransport()
    const reloaded = createOutbox(directory, restartedTransport.transport, { now: clock.now })
    const replayed = await reloaded.replyText({ chatId: 'oc_chat' }, '重启后重复', { key })
    assert.equal(replayed.id, one.id)
    assert.equal(replayed.status, 'delivered')
    await reloaded.drain()
    assert.equal(restartedTransport.calls.length, 0)
    assert.equal((await reloaded.list()).length, 2)
  })
})

test('retries transient transport errors with exponential backoff and delivers exactly once after recovery', async () => {
  await withTemp(async (directory) => {
    const clock = createClock()
    let failures = 2
    let successes = 0
    const { transport, calls } = createTestTransport({
      onText: async () => {
        if (failures === 2) {
          failures = 1
          throw failure({ code: 'ECONNRESET' }, 'socket hang up')
        }
        if (failures === 1) {
          failures = 0
          throw failure({ code: 'ETIMEDOUT' }, 'request timeout')
        }
        successes += 1
      },
    })
    const outbox = createOutbox(directory, transport, { now: clock.now })

    const first = await outbox.replyText({ chatId: 'oc_chat' }, '断线重试', { key: 'retry-1' })
    assert.equal(first.status, 'pending')
    assert.equal(first.attempts, 1)
    assert.equal(
      first.nextAttemptAt,
      new Date(Date.parse(FIXED_START) + 1_000).toISOString(),
    )
    assert.equal(first.lastError?.category, 'network')
    assert.equal(first.lastError?.retryable, true)
    assert.equal(calls.length, 1)
    assert.equal(successes, 0)

    await outbox.drain()
    assert.equal(calls.length, 1)

    clock.advance(999)
    await outbox.drain()
    assert.equal(calls.length, 1)

    clock.advance(1)
    await outbox.drain()
    assert.equal(calls.length, 2)
    const second = await outbox.get('retry-1')
    assert.equal(second?.status, 'pending')
    assert.equal(second?.attempts, 2)
    assert.equal(second?.lastError?.category, 'timeout')
    assert.equal(
      second?.nextAttemptAt,
      new Date(Date.parse(FIXED_START) + 1_000 + 2_000).toISOString(),
    )

    clock.advance(1_999)
    await outbox.drain()
    assert.equal(calls.length, 2)

    clock.advance(1)
    await outbox.drain()
    assert.equal(calls.length, 3)
    assert.equal(successes, 1)
    const delivered = await outbox.get('retry-1')
    assert.equal(delivered?.status, 'delivered')
    assert.equal(delivered?.attempts, 3)
    assert.equal(delivered?.deliveredAt, clock.iso())
    assert.equal(delivered?.nextAttemptAt, undefined)
    assert.equal(delivered?.lastError?.category, 'timeout')

    clock.advance(60_000)
    await outbox.drain()
    assert.equal(calls.length, 3)
    assert.equal(successes, 1)
    const reloadedTransport = createTestTransport()
    const reloaded = createOutbox(directory, reloadedTransport.transport, { now: clock.now })
    await reloaded.drain()
    assert.equal(reloadedTransport.calls.length, 0)
    assert.equal((await reloaded.get('retry-1'))?.status, 'delivered')
  })
})

test('keeps pending messages while disconnected and drains them in order once the transport recovers', async () => {
  await withTemp(async (directory) => {
    const clock = createClock()
    let online = false
    const { transport, calls } = createTestTransport({
      onText: async () => {
        if (!online) throw networkError('network unreachable')
      },
      onCard: async () => {
        if (!online) throw networkError('network unreachable')
        return 'om_card_online'
      },
    })
    const outbox = createOutbox(directory, transport, { now: clock.now, backoff: () => 500 })
    const target = { chatId: 'oc_chat' }
    await outbox.enqueueText({ target, text: '第一封', key: 'disconnect-1' })
    await outbox.enqueueText({ target, text: '第二封', key: 'disconnect-2' })
    await outbox.enqueueCard({
      target,
      card: { header: { title: '卡片' } },
      fallbackText: '第三封',
      key: 'disconnect-3',
    })

    const before = await outbox.drain()
    assert.equal(before.attempted, 3)
    assert.equal(before.delivered, 0)
    assert.equal(before.pending, 3)
    // The card creation failure falls back to text within the same attempt.
    assert.equal(calls.length, 4)
    assert.deepEqual(calls.map((call) => call.method), ['text', 'text', 'card', 'text'])
    for (const key of ['disconnect-1', 'disconnect-2', 'disconnect-3']) {
      const record = await outbox.get(key)
      assert.equal(record?.status, 'pending')
      assert.equal(record?.attempts, 1)
      assert.equal(record?.lastError?.category, 'network')
      assert.equal(
        record?.nextAttemptAt,
        new Date(Date.parse(FIXED_START) + 500).toISOString(),
      )
    }

    await outbox.drain()
    assert.equal(calls.length, 4)

    online = true
    clock.advance(500)
    const after = await outbox.drain()
    assert.equal(after.delivered, 3)
    assert.equal(after.pending, 0)
    assert.equal(calls.length, 7)
    assert.deepEqual(calls.slice(4).map((call) => call.method), ['text', 'text', 'card'])
    assert.equal((await outbox.get('disconnect-1'))?.status, 'delivered')
    assert.equal((await outbox.get('disconnect-2'))?.status, 'delivered')
    const cardRecord = await outbox.get('disconnect-3')
    assert.equal(cardRecord?.status, 'delivered')
    assert.equal(cardRecord?.deliveredVia, 'card')
    assert.equal(cardRecord?.cardMessageId, 'om_card_online')

    clock.advance(60_000)
    await outbox.drain()
    assert.equal(calls.length, 7)
  })
})

test('marks deleted or unreachable threads channel-gone and never retries them', async () => {
  await withTemp(async (directory) => {
    const clock = createClock()
    const variants: Array<{
      label: string
      error: unknown
      expected: 'channel-gone' | 'failed' | 'pending'
      category: OutboxErrorCategory
    }> = [
      {
        label: 'code 230011',
        error: failure({ code: 230011 }, 'message not found'),
        expected: 'channel-gone',
        category: 'channel-gone',
      },
      {
        label: 'code 230001',
        error: failure({ code: 230001 }, 'thread invalid'),
        expected: 'channel-gone',
        category: 'channel-gone',
      },
      {
        label: 'status 404',
        error: failure({ status: 404 }, 'not found'),
        expected: 'channel-gone',
        category: 'channel-gone',
      },
      {
        label: 'status 410',
        error: failure({ status: 410 }, 'gone'),
        expected: 'channel-gone',
        category: 'channel-gone',
      },
      {
        label: 'thread not found',
        error: new Error('thread not found'),
        expected: 'channel-gone',
        category: 'channel-gone',
      },
      {
        label: 'thread deleted',
        error: new Error('thread deleted'),
        expected: 'channel-gone',
        category: 'channel-gone',
      },
      {
        label: 'unreachable',
        error: new Error('target thread unreachable'),
        expected: 'channel-gone',
        category: 'channel-gone',
      },
      {
        label: '不可达',
        error: new Error('目标不可达'),
        expected: 'channel-gone',
        category: 'channel-gone',
      },
      {
        label: '已删除',
        error: new Error('话题已删除'),
        expected: 'channel-gone',
        category: 'channel-gone',
      },
      {
        label: '不存在',
        error: new Error('会话不存在'),
        expected: 'channel-gone',
        category: 'channel-gone',
      },
      {
        label: 'temporary 503',
        error: failure({ status: 503 }, 'service unavailable'),
        expected: 'pending',
        category: 'server',
      },
      {
        label: 'invalid 400',
        error: failure({ status: 400 }, 'invalid request'),
        expected: 'failed',
        category: 'invalid-request',
      },
    ]
    const byLabel = new Map(variants.map((variant) => [variant.label, variant.error]))
    const { transport, calls } = createTestTransport({
      onText: async (_target, text) => {
        const error = byLabel.get(text)
        if (error !== undefined) throw error
      },
    })
    const outbox = createOutbox(directory, transport, { now: clock.now, maxAttempts: 8 })
    const target: OutboxTarget = {
      chatId: 'oc_chat',
      chatType: 'group',
      threadId: 'omt_deleted',
      sourceMessageId: 'om_source',
    }
    for (const variant of variants) {
      await outbox.enqueueText({
        target,
        text: variant.label,
        key: `gone:${variant.label}`,
      })
      assert.equal(
        isChannelGoneError(variant.error),
        variant.expected === 'channel-gone',
        variant.label,
      )
      assert.equal(
        isRetryableError(variant.error),
        variant.expected === 'pending',
        variant.label,
      )
    }

    const result = await outbox.drain()
    assert.equal(result.attempted, variants.length)
    assert.equal(result.pending, 1)
    assert.equal(result.failed, 1)
    assert.equal(result.channelGone, variants.length - 2)
    for (const variant of variants) {
      const record = await outbox.get(`gone:${variant.label}`)
      assert.ok(record, variant.label)
      assert.equal(record.status, variant.expected, variant.label)
      assert.equal(record.attempts, 1, variant.label)
      assert.equal(record.lastError?.category, variant.category, variant.label)
      assert.equal(record.lastError?.retryable, variant.expected === 'pending', variant.label)
      assert.equal(
        record.nextAttemptAt,
        variant.expected === 'pending'
          ? new Date(Date.parse(FIXED_START) + 1_000).toISOString()
          : undefined,
        variant.label,
      )
    }

    const callsAfterFirst = calls.length
    clock.advance(3_600_000)
    await outbox.drain()
    for (const variant of variants) {
      const record = await outbox.get(`gone:${variant.label}`)
      if (variant.expected === 'pending') {
        assert.equal(record?.status, 'pending', variant.label)
        assert.equal(record?.attempts, 2, variant.label)
      } else {
        assert.equal(record?.status, variant.expected, variant.label)
        assert.equal(record?.attempts, 1, variant.label)
      }
    }
    assert.equal(calls.length, callsAfterFirst + 1)

    clock.advance(2_000)
    const reloadedTransport = createTestTransport()
    const reloaded = createOutbox(directory, reloadedTransport.transport, { now: clock.now })
    await reloaded.drain()
    assert.equal(reloadedTransport.calls.length, 1)
    assert.equal((await reloaded.get('gone:code 230011'))?.status, 'channel-gone')
    assert.equal((await reloaded.get('gone:code 230011'))?.attempts, 1)
    assert.equal((await reloaded.get('gone:invalid 400'))?.status, 'failed')
    assert.equal((await reloaded.get('gone:temporary 503'))?.attempts, 3)
  })
})

test('sends a ticket final status once across duplicate enqueue and concurrent drains', async () => {
  await withTemp(async (directory) => {
    const clock = createClock()
    let successCount = 0
    const { transport, calls } = createTestTransport({
      onText: async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 20))
        successCount += 1
      },
    })
    const outbox = createOutbox(directory, transport, { now: clock.now })
    const completed = workerTask({
      id: 'T1',
      status: 'completed',
      result: '完成',
      finishedAt: FIXED_START,
    })
    const [a, b] = await Promise.all([
      outbox.notifyTask({ task: completed, phase: 'final' }),
      outbox.notifyTask({ task: completed, phase: 'final' }),
    ])
    assert.equal(ticketFinalKey('T1', 'completed'), 'ticket:T1:final:completed')
    assert.equal(a.id, `outbox-${ticketFinalKey('T1', 'completed')}`)
    assert.equal(b.id, a.id)
    assert.equal(a.status, 'delivered')
    assert.equal(b.status, 'delivered')
    assert.equal(calls.length, 1)
    assert.equal(successCount, 1)
    assert.equal((await outbox.list()).length, 1)

    const replay = await outbox.notifyTask({ task: completed, phase: 'final' })
    assert.equal(replay.id, a.id)
    assert.equal(replay.status, 'delivered')
    assert.equal(calls.length, 1)

    const running = workerTask({ id: 'T1', status: 'running' })
    const progress = await outbox.notifyTask({ task: running, phase: 'progress' })
    assert.equal(progress.id, `outbox-${ticketProgressKey('T1')}`)
    assert.equal(ticketProgressKey('T1'), 'ticket:T1:progress')
    assert.notEqual(progress.id, a.id)
    assert.equal(progress.status, 'delivered')
    assert.equal(calls.length, 2)
    await outbox.notifyTask({ task: running, phase: 'progress' })
    assert.equal(calls.length, 2)

    const failed = workerTask({ id: 'T1', status: 'failed', error: 'boom' })
    const failedRecord = await outbox.notifyTask({ task: failed, phase: 'final' })
    assert.equal(failedRecord.id, `outbox-${ticketFinalKey('T1', 'failed')}`)
    assert.equal(failedRecord.status, 'delivered')
    assert.equal(calls.length, 3)
    assert.equal(new Set((await outbox.list()).map((record) => record.id)).size, 3)

    const secondTask = workerTask({ id: 'T2', status: 'completed', result: '第二个' })
    await outbox.enqueueTaskNotification({ task: secondTask, phase: 'final' })
    const results = await Promise.all([outbox.drain(), outbox.drain(), outbox.drain()])
    const secondId = `outbox-${ticketFinalKey('T2', 'completed')}`
    assert.equal(calls.filter((call) => call.recordId === secondId).length, 1)
    assert.equal((await outbox.get(secondId))?.status, 'delivered')
    // Concurrent drain callers share the in-flight drain and its summary.
    for (const result of results) assert.equal(result.delivered, 1)
    assert.equal(successCount, 4)
  })
})

test('falls back to plain text when card update fails or cardMessageId is missing', async () => {
  await withTemp(async (directory) => {
    const clock = createClock()
    let textFailures = 0
    const { transport, calls } = createTestTransport({
      onText: async () => {
        if (textFailures > 0) {
          textFailures -= 1
          throw networkError('temporary text failure')
        }
      },
      onUpdate: async () => {
        throw failure({ status: 500 }, 'card patch failed')
      },
    })
    const outbox = createOutbox(directory, transport, { now: clock.now })
    const target = { chatId: 'oc_chat' }
    const card: TaskCard = { header: { title: { tag: 'plain_text', content: '结果' } } }

    const fallback = await outbox.updateCard(
      target,
      'om_card_1',
      card,
      '卡片更新失败，回退文本',
      { key: 'card-update-fallback' },
    )
    assert.equal(fallback.kind, 'card-update')
    assert.equal(fallback.status, 'delivered')
    assert.equal(fallback.deliveredVia, 'text')
    assert.equal(fallback.cardMessageId, 'om_card_1')
    assert.equal(fallback.attempts, 1)
    assert.equal(fallback.lastError?.category, 'server')
    assert.deepEqual(calls.map((call) => call.method), ['update', 'text'])
    assert.equal(calls[0]?.method === 'update' ? calls[0].cardMessageId : '', 'om_card_1')
    assert.equal(
      calls[1]?.method === 'text' ? calls[1].text : '',
      '卡片更新失败，回退文本',
    )

    const callsBefore = calls.length
    await outbox.drain()
    assert.equal(calls.length, callsBefore)
    await outbox.updateCard(target, 'om_card_1', card, '不应再次发送', {
      key: 'card-update-fallback',
    })
    assert.equal(calls.length, callsBefore)

    const missing = await outbox.updateCard(
      target,
      undefined,
      card,
      '没有卡片消息 ID，直接发文本',
      { key: 'card-update-missing-id' },
    )
    assert.equal(missing.status, 'delivered')
    assert.equal(missing.deliveredVia, 'text')
    assert.equal(missing.cardMessageId, undefined)
    assert.equal(missing.lastError, undefined)
    assert.equal(calls.length, callsBefore + 1)
    const lastCall = calls[calls.length - 1]
    assert.equal(lastCall?.method, 'text')
    assert.equal(
      lastCall?.method === 'text' ? lastCall.text : '',
      '没有卡片消息 ID，直接发文本',
    )
    assert.equal(calls.filter((call) => call.method === 'update').length, 1)

    // When both the card update and the fallback text fail transiently, retry the
    // whole logical message and deliver the fallback exactly once.
    textFailures = 1
    const retried = await outbox.updateCard(target, 'om_card_1', card, '失败后重试的回退文本', {
      key: 'card-update-retry',
    })
    assert.equal(retried.status, 'pending')
    assert.equal(retried.attempts, 1)
    assert.equal(retried.lastError?.category, 'network')
    assert.equal(
      retried.nextAttemptAt,
      new Date(Date.parse(FIXED_START) + 1_000).toISOString(),
    )
    clock.advance(1_000)
    const drain = await outbox.drain()
    assert.equal(drain.delivered, 1)
    const recovered = await outbox.get('card-update-retry')
    assert.equal(recovered?.status, 'delivered')
    assert.equal(recovered?.attempts, 2)
    assert.equal(recovered?.deliveredVia, 'text')
    const retryCalls = calls.filter((call) => call.recordId === recovered?.id)
    assert.deepEqual(retryCalls.map((call) => call.method), [
      'update',
      'text',
      'update',
      'text',
    ])
    clock.advance(60_000)
    await outbox.drain()
    assert.equal(calls.filter((call) => call.recordId === recovered?.id).length, 4)
  })
})

test('falls back to plain text when card creation fails and records cardMessageId on success', async () => {
  await withTemp(async (directory) => {
    const clock = createClock()
    let cardAttempts = 0
    const { transport, calls } = createTestTransport({
      onCard: async () => {
        cardAttempts += 1
        if (cardAttempts === 1) throw failure({ status: 500 }, 'card create failed')
        return 'om_card_created'
      },
    })
    const outbox = createOutbox(directory, transport, { now: clock.now })
    const target = { chatId: 'oc_chat' }
    const card: TaskCard = { header: { title: { tag: 'plain_text', content: '任务' } } }

    const failedCard = await outbox.createCard(target, card, '创建卡片失败时的文本', {
      key: 'card-create-fallback',
    })
    assert.equal(failedCard.status, 'delivered')
    assert.equal(failedCard.deliveredVia, 'text')
    assert.equal(failedCard.cardMessageId, undefined)
    assert.equal(failedCard.lastError?.category, 'server')
    assert.deepEqual(calls.map((call) => call.method), ['card', 'text'])

    const created = await outbox.createCard(target, card, '不应使用的回退文本', {
      key: 'card-create-ok',
    })
    assert.equal(created.status, 'delivered')
    assert.equal(created.deliveredVia, 'card')
    assert.equal(created.cardMessageId, 'om_card_created')
    assert.equal(created.lastError, undefined)
    assert.deepEqual(calls.map((call) => call.method), ['card', 'text', 'card'])

    const textOnly = createTestTransport({ supportCard: false, supportUpdate: false })
    const textOnlyOutbox = createOutbox(
      directory,
      textOnly.transport,
      { now: clock.now },
      'outbox-text-only.json',
    )
    const noCard = await textOnlyOutbox.createCard(target, card, '没有卡片能力', {
      key: 'card-unsupported',
    })
    assert.equal(noCard.status, 'delivered')
    assert.equal(noCard.deliveredVia, 'text')
    assert.deepEqual(textOnly.calls.map((call) => call.method), ['text'])
  })
})

test('start drains pending messages automatically and stop clears the timer', async () => {
  await withTemp(async (directory) => {
    let deliveries = 0
    const { transport, calls } = createTestTransport({
      onText: async () => {
        deliveries += 1
      },
    })
    const outbox = createOutbox(directory, transport, { pollIntervalMs: 10 })
    await outbox.enqueueText({
      target: { chatId: 'oc_chat' },
      text: '启动前排队',
      key: 'start-1',
    })
    await outbox.start({ intervalMs: 10 })
    assert.equal(deliveries, 1)
    assert.equal((await outbox.get('start-1'))?.status, 'delivered')

    await outbox.enqueueText({
      target: { chatId: 'oc_chat' },
      text: '启动后排队',
      key: 'start-2',
    })
    await waitFor(async () => (await outbox.get('start-2'))?.status === 'delivered', 2_000)
    assert.equal(deliveries, 2)

    outbox.stop()
    const callsAtStop = calls.length
    await new Promise<void>((resolve) => setTimeout(resolve, 40))
    assert.equal(calls.length, callsAtStop)
    outbox.stop()
  })
})

test('the outbox timer is unref-ed so starting without stop does not keep the process alive', { timeout: 10_000 }, async () => {
  await withTemp(async (directory) => {
    const moduleUrl = new URL('../src/runtime/outbox.js', import.meta.url).href
    const filePath = path.join(directory, 'outbox.json')
    const script = [
      `const { Outbox } = await import(${JSON.stringify(moduleUrl)});`,
      `const outbox = new Outbox({ filePath: ${JSON.stringify(filePath)}, transport: { sendText: async () => {} } });`,
      `await outbox.start({ intervalMs: 60000 });`,
      `process.stdout.write('outbox-started\\n');`,
    ].join('\n')
    const { stdout } = await execFileAsync(
      process.execPath,
      ['--input-type=module', '-e', script],
      { timeout: 3_000 },
    )
    assert.equal(stdout.trim(), 'outbox-started')
    assert.equal(
      (await readdir(directory)).filter((name) => name.endsWith('.tmp')).length,
      0,
    )
  })
})

test('ordinary replies and task notifications keep separate stable identities in the same chat', async () => {
  await withTemp(async (directory) => {
    const clock = createClock()
    const { transport, calls } = createTestTransport({
      onCard: async () => 'om_card_started',
    })
    const outbox = createOutbox(directory, transport, { now: clock.now })
    const target = { chatId: 'oc_same_chat' }
    const replyOne = await outbox.replyText(target, '普通回复一')
    const replyTwo = await outbox.replyText(target, '普通回复二')
    assert.match(replyOne.id, /^outbox-/)
    assert.match(replyTwo.id, /^outbox-/)
    assert.notEqual(replyOne.id, replyTwo.id)
    assert.equal(replyOne.key, undefined)
    assert.equal(replyTwo.key, undefined)

    const taskBase = { id: 'T9', chatId: 'oc_same_chat' }
    const started = await outbox.notifyTask({
      task: workerTask({ ...taskBase, status: 'running' }),
      phase: 'started',
    })
    assert.equal(started.id, `outbox-${ticketStartedKey('T9')}`)
    assert.equal(ticketStartedKey('T9'), 'ticket:T9:started')
    assert.equal(started.deliveredVia, 'card')
    assert.equal(started.cardMessageId, 'om_card_started')
    const progress = await outbox.notifyTask({
      task: workerTask({ ...taskBase, status: 'running' }),
      phase: 'progress',
      cardMessageId: 'om_card_started',
    })
    assert.equal(progress.id, `outbox-${ticketProgressKey('T9')}`)
    assert.equal(progress.deliveredVia, 'card-update')
    const final = await outbox.notifyTask({
      task: workerTask({ ...taskBase, status: 'completed', result: '完成' }),
      phase: 'final',
      cardMessageId: 'om_card_started',
    })
    assert.equal(final.id, `outbox-${ticketFinalKey('T9', 'completed')}`)
    assert.equal(final.deliveredVia, 'card-update')

    const replay = await outbox.notifyTask({
      task: workerTask({ ...taskBase, status: 'completed', result: '另一个结果' }),
      phase: 'final',
      cardMessageId: 'om_card_started',
    })
    assert.equal(replay.id, final.id)
    assert.equal(replay.status, 'delivered')
    assert.equal(calls.length, 5)
    assert.deepEqual(calls.map((call) => call.method), ['text', 'text', 'card', 'update', 'update'])
    const records = await outbox.list()
    assert.deepEqual(records.map((record) => record.id), [
      replyOne.id,
      replyTwo.id,
      started.id,
      progress.id,
      final.id,
    ])
    for (const record of records) assert.equal(record.target.chatId, 'oc_same_chat')
    assert.equal(new Set(records.map((record) => record.id)).size, 5)
  })
})

test('enqueues schedule receipts as their own deduplicated kind', async () => {
  await withTemp(async (directory) => {
    const clock = createClock()
    const { transport, calls } = createTestTransport()
    const outbox = createOutbox(directory, transport, { now: clock.now })
    const target: OutboxTarget = {
      chatId: 'oc_group',
      chatType: 'group',
      threadId: 'omt_schedule',
      sourceMessageId: 'om_schedule',
    }
    const trigger = '2026-12-30T01:00:00.000Z'
    const key = scheduleReceiptKey('schedule-1', trigger)
    assert.equal(key, 'schedule:schedule-1:receipt:2026-12-30T01:00:00.000Z')
    const receipt = await outbox.sendScheduleReceipt({
      target,
      text: '定时计划 schedule-1 已执行。',
      scheduleId: 'schedule-1',
      trigger,
    })
    assert.equal(receipt.kind, 'schedule-receipt')
    assert.equal(receipt.key, key)
    assert.equal(receipt.id, `outbox-${key}`)
    assert.equal(receipt.status, 'delivered')
    assert.deepEqual(calls, [
      {
        method: 'text',
        target,
        text: '定时计划 schedule-1 已执行。',
        recordId: receipt.id,
      },
    ])
    const duplicate = await outbox.sendScheduleReceipt({
      target,
      text: '重复回执',
      scheduleId: 'schedule-1',
      trigger,
    })
    assert.equal(duplicate.id, receipt.id)
    assert.equal(
      duplicate.payload.mode === 'text' ? duplicate.payload.text : '',
      '定时计划 schedule-1 已执行。',
    )
    assert.equal(calls.length, 1)
    assert.equal((await outbox.list()).length, 1)
  })
})

test('adapts existing TaskTransport methods for replies, task cards, updates and text fallback', async () => {
  await withTemp(async (directory) => {
    const clock = createClock()
    const calls: string[] = []
    const seen: Record<string, unknown> = {}
    const taskTransport: TaskTransport = {
      sendText: async (chatId, text) => {
        calls.push(`sendText:${chatId}:${text}`)
      },
      sendTargetText: async (target, text) => {
        calls.push(`sendTargetText:${target.chatId}:${text}`)
        seen.target = target
      },
      sendTaskText: async (task, text) => {
        calls.push(`sendTaskText:${task.id}:${text}`)
      },
      sendCard: async (chatId, card) => {
        calls.push(`sendCard:${chatId}`)
        seen.plainCard = card
        return 'om_plain_card'
      },
      sendTaskCard: async (task, card) => {
        calls.push(`sendTaskCard:${task.id}`)
        seen.taskCard = card
        return 'om_task_card'
      },
      updateCard: async (messageId, card) => {
        calls.push(`updateCard:${messageId}`)
        seen.updatedCard = card
      },
    }
    const outbox = createOutbox(directory, createOutboxTransport(taskTransport), {
      now: clock.now,
    })

    const groupTarget: OutboxTarget = {
      chatId: 'oc_group',
      chatType: 'group',
      threadId: 'omt_thread',
      sourceMessageId: 'om_source',
    }
    await outbox.replyText(groupTarget, '线程里的普通回复')
    assert.equal(calls[0], 'sendTargetText:oc_group:线程里的普通回复')
    assert.deepEqual(seen.target, groupTarget)

    const plainCard = await outbox.createCard(
      groupTarget,
      { header: { title: '普通卡片' } },
      '普通卡片回退',
    )
    assert.equal(plainCard.cardMessageId, 'om_plain_card')
    assert.equal(plainCard.deliveredVia, 'card')
    assert.equal(calls[1], 'sendCard:oc_group')

    const task = workerTask({
      id: 'T-adapter',
      chatId: 'oc_group',
      chatType: 'group',
      threadId: 'omt_thread',
      sourceMessageId: 'om_source',
      status: 'running',
    })
    const started = await outbox.notifyTask({ task, phase: 'started' })
    assert.equal(started.deliveredVia, 'card')
    assert.equal(started.cardMessageId, 'om_task_card')
    assert.equal(calls[2], 'sendTaskCard:T-adapter')

    const finalTask = workerTask({ ...task, status: 'completed', result: '完成' })
    const final = await outbox.notifyTask({
      task: finalTask,
      phase: 'final',
      cardMessageId: 'om_task_card',
    })
    assert.equal(final.deliveredVia, 'card-update')
    assert.equal(calls[3], 'updateCard:om_task_card')

    const failingTransport: TaskTransport = {
      ...taskTransport,
      updateCard: async () => {
        throw failure({ status: 500 }, 'update failed')
      },
    }
    const fallbackOutbox = createOutbox(
      directory,
      createOutboxTransport(failingTransport),
      { now: clock.now },
      'outbox-fallback.json',
    )
    const fallbackTask = workerTask({
      id: 'T-fallback',
      chatId: 'oc_group',
      chatType: 'group',
      threadId: 'omt_thread',
      sourceMessageId: 'om_source',
      status: 'completed',
      result: '完成',
    })
    const fallback = await fallbackOutbox.notifyTask({
      task: fallbackTask,
      phase: 'final',
      cardMessageId: 'om_task_card',
      text: '任务完成的回退文本',
    })
    assert.equal(fallback.status, 'delivered')
    assert.equal(fallback.deliveredVia, 'text')
    assert.equal(calls[calls.length - 1], 'sendTaskText:T-fallback:任务完成的回退文本')

    const minimalCalls: string[] = []
    const minimal: TaskTransport = {
      sendText: async (chatId, text) => {
        minimalCalls.push(`sendText:${chatId}:${text}`)
      },
    }
    const minimalOutbox = createOutbox(
      directory,
      createOutboxTransport(minimal),
      { now: clock.now },
      'outbox-minimal.json',
    )
    await minimalOutbox.replyText({ chatId: 'oc_private' }, '只有 sendText 的回复')
    await minimalOutbox.notifyTask({
      task: workerTask({
        id: 'T-min',
        chatId: 'oc_private',
        status: 'completed',
        result: '完成',
      }),
      phase: 'final',
      text: '任务通知回退',
    })
    assert.deepEqual(minimalCalls, [
      'sendText:oc_private:只有 sendText 的回复',
      'sendText:oc_private:任务通知回退',
    ])
  })
})

test('default error classifier retries network/timeout/temporary errors and stops on invalid or gone errors', () => {
  const retryableCases: Array<[unknown, OutboxErrorCategory]> = [
    [failure({ code: 'ECONNRESET' }, 'socket hang up'), 'network'],
    [failure({ code: 'ETIMEDOUT' }, 'request timeout'), 'timeout'],
    [failure({ status: 429 }, 'too many requests'), 'rate-limit'],
    [failure({ status: 503 }, 'service unavailable'), 'server'],
    [new Error('temporary network glitch'), 'network'],
    [failure({ code: 99991400 }, 'rate limited'), 'rate-limit'],
  ]
  for (const [error, category] of retryableCases) {
    assert.equal(isChannelGoneError(error), false)
    assert.equal(classifyOutboxError(error), category)
    assert.equal(isRetryableError(error), true, String(category))
  }
  const invalidCases: Array<[unknown, OutboxErrorCategory]> = [
    [failure({ status: 400 }, 'invalid request'), 'invalid-request'],
    [failure({ code: 'EINVAL' }, 'bad field'), 'invalid-request'],
    [failure({ code: 99991663 }, 'permission denied'), 'invalid-request'],
    [new Error('invalid request payload'), 'invalid-request'],
  ]
  for (const [error, category] of invalidCases) {
    assert.equal(classifyOutboxError(error), category)
    assert.equal(isRetryableError(error), false)
  }
  const goneCases: unknown[] = [
    failure({ code: 230011 }),
    failure({ code: 230001 }),
    failure({ status: 404 }),
    failure({ status: 410 }),
    new Error('thread not found'),
    new Error('thread deleted'),
    new Error('目标不可达'),
    new Error('会话已删除'),
    new Error('会话不存在'),
  ]
  for (const error of goneCases) {
    assert.equal(isChannelGoneError(error), true)
    assert.equal(classifyOutboxError(error), 'channel-gone')
    assert.equal(isRetryableError(error), false)
  }
  assert.equal(defaultBackoffMs(1), 1_000)
  assert.equal(defaultBackoffMs(2), 2_000)
  assert.equal(defaultBackoffMs(3), 4_000)
  assert.equal(defaultBackoffMs(100), 300_000)
})

test('uses injected clock, backoff, and retryability classifier', async () => {
  await withTemp(async (directory) => {
    const clock = createClock()
    const { transport, calls } = createTestTransport({
      onText: async (_target, text) => {
        if (text === 'custom-retry') throw failure({ custom: true }, 'custom temporary')
        throw failure({ custom: false }, 'custom permanent')
      },
    })
    const outbox = createOutbox(directory, transport, {
      now: clock.now,
      backoff: (attempt) => attempt * 100,
      retryable: (error) => (error as { custom?: boolean }).custom === true,
    })
    const retry = await outbox.replyText({ chatId: 'oc_chat' }, 'custom-retry', {
      key: 'custom-retry',
    })
    assert.equal(retry.status, 'pending')
    assert.equal(retry.attempts, 1)
    assert.equal(
      retry.nextAttemptAt,
      new Date(Date.parse(FIXED_START) + 100).toISOString(),
    )
    assert.equal(retry.lastError?.retryable, true)

    const permanent = await outbox.replyText({ chatId: 'oc_chat' }, 'custom-permanent', {
      key: 'custom-permanent',
    })
    assert.equal(permanent.status, 'failed')
    assert.equal(permanent.attempts, 1)
    assert.equal(permanent.lastError?.retryable, false)
    assert.equal(permanent.nextAttemptAt, undefined)
    assert.equal(calls.length, 2)

    clock.advance(100)
    await outbox.drain()
    assert.equal(calls.length, 3)
    assert.equal((await outbox.get('custom-retry'))?.attempts, 2)
    assert.equal(
      (await outbox.get('custom-retry'))?.nextAttemptAt,
      new Date(Date.parse(FIXED_START) + 100 + 200).toISOString(),
    )
    assert.equal((await outbox.get('custom-permanent'))?.attempts, 1)
  })
})

test('marks a retryable failure as failed after maxAttempts', async () => {
  await withTemp(async (directory) => {
    const clock = createClock()
    const { transport, calls } = createTestTransport({
      onText: async () => {
        throw networkError('still offline')
      },
    })
    const outbox = createOutbox(directory, transport, {
      now: clock.now,
      maxAttempts: 2,
      backoff: () => 0,
    })
    const first = await outbox.replyText({ chatId: 'oc_chat' }, '一直失败', {
      key: 'exhaust',
    })
    assert.equal(first.status, 'pending')
    assert.equal(first.attempts, 1)
    assert.equal(first.nextAttemptAt, FIXED_START)

    const second = await outbox.drain()
    assert.equal(second.failed, 1)
    assert.equal(second.pending, 0)
    const exhausted = await outbox.get('exhaust')
    assert.equal(exhausted?.status, 'failed')
    assert.equal(exhausted?.attempts, 2)
    assert.equal(exhausted?.lastError?.retryable, true)
    assert.equal(exhausted?.nextAttemptAt, undefined)
    assert.equal(calls.length, 2)
    await outbox.drain()
    assert.equal(calls.length, 2)
  })
})

test('recovers pending and retry records after restart without resending delivered or channel-gone messages', async () => {
  await withTemp(async (directory) => {
    const clock = createClock()
    const firstTransport = createTestTransport({
      onText: async (_target, text) => {
        if (text === 'retry-after-restart') throw networkError()
        if (text === 'thread-gone') throw new Error('thread not found')
      },
    })
    const outbox = createOutbox(directory, firstTransport.transport, { now: clock.now })
    const target = { chatId: 'oc_chat' }
    await outbox.enqueueText({ target, text: 'retry-after-restart', key: 'restart-retry' })
    await outbox.enqueueText({ target, text: 'already-delivered', key: 'restart-delivered' })
    await outbox.enqueueText({ target, text: 'thread-gone', key: 'restart-gone' })
    const firstDrain = await outbox.drain()
    assert.equal(firstDrain.attempted, 3)
    assert.equal(firstDrain.pending, 1)
    assert.equal(firstDrain.delivered, 1)
    assert.equal(firstDrain.channelGone, 1)
    await outbox.enqueueText({ target, text: 'never-attempted', key: 'restart-fresh' })
    assert.equal((await outbox.get('restart-retry'))?.status, 'pending')
    assert.equal(
      (await outbox.get('restart-retry'))?.nextAttemptAt,
      new Date(Date.parse(FIXED_START) + 1_000).toISOString(),
    )
    outbox.stop()

    const secondTransport = createTestTransport()
    const restarted = createOutbox(directory, secondTransport.transport, { now: clock.now })
    const loaded = await restarted.list()
    assert.equal(loaded.length, 4)
    assert.deepEqual(
      loaded.map((record) => record.status),
      ['pending', 'delivered', 'channel-gone', 'pending'],
    )

    const secondDrain = await restarted.drain()
    assert.equal(secondDrain.delivered, 1)
    assert.equal(secondDrain.pending, 1)
    assert.deepEqual(
      secondTransport.calls.map((call) => (call.method === 'text' ? call.text : '')),
      ['never-attempted'],
    )
    assert.equal((await restarted.get('restart-fresh'))?.status, 'delivered')
    assert.equal((await restarted.get('restart-retry'))?.status, 'pending')

    clock.advance(1_000)
    const thirdDrain = await restarted.drain()
    assert.equal(thirdDrain.delivered, 1)
    assert.equal(thirdDrain.pending, 0)
    assert.deepEqual(
      secondTransport.calls.map((call) => (call.method === 'text' ? call.text : '')),
      ['never-attempted', 'retry-after-restart'],
    )
    const retried = await restarted.get('restart-retry')
    assert.equal(retried?.status, 'delivered')
    assert.equal(retried?.attempts, 2)
    assert.equal(retried?.deliveredVia, 'text')
    assert.equal((await restarted.get('restart-delivered'))?.attempts, 1)

    const restoredDelivered = await restarted.enqueueText({
      target,
      text: '重复投递已完成消息',
      key: 'restart-delivered',
    })
    assert.equal(restoredDelivered.status, 'delivered')
    const restoredGone = await restarted.enqueueText({
      target,
      text: '重复投递已丢失线程',
      key: 'restart-gone',
    })
    assert.equal(restoredGone.status, 'channel-gone')
    clock.advance(60_000)
    await restarted.drain()
    assert.equal(secondTransport.calls.length, 2)
    assert.equal((await restarted.list()).length, 4)
    assert.equal((await restarted.get('restart-gone'))?.status, 'channel-gone')
  })
})

test('reports corrupt outbox files without overwriting them and keeps the old file when an atomic write fails', async () => {
  await withTemp(async (directory) => {
    const filePath = path.join(directory, 'bot-home', 'outbox.json')
    const transport = createTestTransport()
    const clock = createClock()
    const outbox = createOutbox(directory, transport.transport, { now: clock.now })
    const first = await outbox.replyText({ chatId: 'oc_chat' }, '旧消息', { key: 'atomic-1' })
    assert.equal(first.status, 'delivered')
    const original = await readFile(filePath, 'utf8')
    assert.equal((await stat(filePath)).mode & 0o777, 0o600)

    await chmod(path.dirname(filePath), 0o500)
    try {
      await assert.rejects(() =>
        outbox.enqueueText({
          target: { chatId: 'oc_chat' },
          text: '写入失败的新消息',
          key: 'atomic-2',
        }),
      )
      assert.equal(await readFile(filePath, 'utf8'), original)
      assert.equal((await outbox.list()).length, 1)
      assert.equal(await outbox.get('atomic-2'), undefined)
    } finally {
      await chmod(path.dirname(filePath), 0o700)
    }
    assert.equal(
      (await readdir(path.dirname(filePath))).filter((name) => name.endsWith('.tmp')).length,
      0,
    )

    for (const corrupt of [
      '{"broken"',
      'null',
      JSON.stringify([{ id: 'outbox-x', status: 'pending' }]),
      JSON.stringify([{ ...first, status: 'unknown' }]),
      JSON.stringify([first, first]),
    ]) {
      await writeFile(filePath, corrupt, 'utf8')
      const broken = createOutbox(directory, transport.transport, { now: clock.now })
      await assert.rejects(() => broken.initialize(), OutboxFileError)
      await assert.rejects(
        () => broken.enqueueText({ target: { chatId: 'oc_chat' }, text: '不应覆盖' }),
        OutboxFileError,
      )
      await assert.rejects(() => broken.drain(), OutboxFileError)
      assert.equal(await readFile(filePath, 'utf8'), corrupt)
    }
  })
})

test('transport failures stay inside the outbox and never rerun worker execution callbacks', async () => {
  await withTemp(async (directory) => {
    const clock = createClock()
    const worker = {
      runs: 0,
      reruns: 0,
      storedResult: undefined as string | undefined,
      async run(): Promise<WorkerTask> {
        this.runs += 1
        this.storedResult = '持久化的结果'
        return workerTask({
          id: 'T-worker',
          status: 'completed',
          result: this.storedResult,
          finishedAt: FIXED_START,
        })
      },
      async rerun(): Promise<void> {
        this.reruns += 1
      },
    }

    const task = await worker.run()
    let online = false
    const { transport, calls } = createTestTransport({
      onText: async () => {
        if (!online) throw networkError('delivery down')
      },
    })
    const outbox = createOutbox(directory, transport, { now: clock.now, backoff: () => 500 })
    const failedDelivery = await outbox.notifyTask({ task, phase: 'final' })
    assert.equal(failedDelivery.status, 'pending')
    assert.equal(failedDelivery.attempts, 1)
    assert.equal(failedDelivery.lastError?.category, 'network')
    assert.equal(worker.runs, 1)
    assert.equal(worker.reruns, 0)
    assert.equal(worker.storedResult, '持久化的结果')
    assert.equal(task.status, 'completed')
    assert.equal(task.result, '持久化的结果')
    assert.equal(calls.length, 1)

    online = true
    clock.advance(500)
    const drain = await outbox.drain()
    assert.equal(drain.delivered, 1)
    assert.equal(worker.runs, 1)
    assert.equal(worker.reruns, 0)
    assert.equal(
      (await outbox.get(`outbox-${ticketFinalKey('T-worker', 'completed')}`))?.status,
      'delivered',
    )
    assert.equal(calls.length, 2)
    assert.equal(worker.storedResult, '持久化的结果')
  })
})

test('outbox task notifier mirrors worker notifications and suppresses group chats by default', async () => {
  await withTemp(async (directory) => {
    const clock = createClock()
    const { transport, calls } = createTestTransport({
      onCard: async () => 'om_notify_card',
    })
    const outbox = createOutbox(directory, transport, { now: clock.now })
    const notifier = createOutboxTaskNotifier(outbox)
    const running = workerTask({
      id: 'T-notify',
      status: 'running',
      chatId: 'oc_private',
    })
    const cardMessageId = await notifier.notifyStarted?.(running)
    assert.equal(cardMessageId, 'om_notify_card')
    await notifier.notifyProgress({ ...running, cardMessageId })
    await notifier.notifyProgress({ ...running, cardMessageId })
    await notifier.notifyFinal({
      ...running,
      status: 'completed',
      result: '完成',
      cardMessageId,
      finishedAt: FIXED_START,
    })
    await notifier.notifyFinal({
      ...running,
      status: 'completed',
      result: '完成',
      cardMessageId,
      finishedAt: FIXED_START,
    })
    assert.deepEqual(calls.map((call) => call.method), ['card', 'update', 'update'])
    const list = await outbox.list()
    assert.deepEqual(
      list.map((record) => record.key),
      [
        ticketStartedKey('T-notify'),
        ticketProgressKey('T-notify'),
        ticketFinalKey('T-notify', 'completed'),
      ],
    )
    assert.ok(list.every((record) => record.status === 'delivered'))

    const group = workerTask({
      id: 'T-group',
      chatId: 'oc_group',
      chatType: 'group',
      threadId: 'omt_x',
      sourceMessageId: 'om_x',
      status: 'running',
    })
    assert.equal(await notifier.notifyStarted?.(group), undefined)
    await notifier.notifyProgress(group)
    await notifier.notifyFinal({ ...group, status: 'completed', result: '完成' })
    assert.equal(calls.length, 3)
    assert.equal((await outbox.list()).length, 3)

    const failing = createTestTransport({
      onText: async () => {
        throw networkError()
      },
    })
    const failingOutbox = createOutbox(
      directory,
      failing.transport,
      { now: clock.now },
      'outbox-notifier-fail.json',
    )
    const failingNotifier = createOutboxTaskNotifier(failingOutbox)
    const failedTask = workerTask({
      id: 'T-fail',
      status: 'completed',
      result: '完成',
      chatId: 'oc_private',
    })
    await failingNotifier.notifyFinal(failedTask)
    const pending = await failingOutbox.get(ticketFinalKey('T-fail', 'completed'))
    assert.equal(pending?.status, 'pending')
    assert.equal(failing.calls.length, 1)
  })
})
