import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { Scheduler } from '../src/schedules/scheduler.js'
import { ScheduleStore } from '../src/schedules/store.js'
import type {
  ScheduleCreateRequest,
  ScheduleExecutionResult,
  ScheduleExecutor,
  ScheduleSendText,
} from '../src/schedules/types.js'

async function withTemp(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mylulu-scheduler-'))
  try {
    await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

function onceRequest(overrides: Partial<ScheduleCreateRequest> = {}): ScheduleCreateRequest {
  return {
    chatId: 'oc_schedule',
    backend: 'dsh',
    timezone: 'Asia/Shanghai',
    catchUp: false,
    timing: { kind: 'once', localDate: '2026-12-30', localTime: '09:00' },
    instruction: '生成昨日工作摘要',
    ...overrides,
  }
}

function recorderExecutor(
  result: ScheduleExecutionResult = { status: 'completed', result: '执行结果', alreadySent: false },
) {
  const calls: string[] = []
  const executor: ScheduleExecutor = async (schedule) => {
    calls.push(schedule.id)
    return { ...result }
  }
  return { calls, executor }
}

test('a one-off plan fires once at its due time, notifies the creator, and survives restart', { timeout: 10_000 }, async () => {
  await withTemp(async (directory) => {
    const file = path.join(directory, 'schedules.json')
    const current = { now: new Date('2026-12-29T00:00:00.000Z') }
    const executor = recorderExecutor()
    const sent: Array<[string, string]> = []
    const sendText = async (chatId: string, text: string): Promise<void> => {
      sent.push([chatId, text])
    }
    const scheduler = new Scheduler({
      store: new ScheduleStore(file),
      executor: executor.executor,
      defaultTimezone: 'Asia/Shanghai',
      tickMs: 60_000,
      catchUpGraceMs: 120_000,
      now: () => current.now,
    })
    try {
      await scheduler.start(sendText)
      const created = await scheduler.create(onceRequest())
      assert.equal(created.backend, 'dsh')
      assert.equal(created.nextRunAt, '2026-12-30T01:00:00.000Z')
      assert.deepEqual(executor.calls, [])

      current.now = new Date('2026-12-30T01:00:10.000Z')
      await scheduler.tick(current.now)
      await scheduler.waitForIdle()
      assert.equal(executor.calls.length, 1)
      assert.equal(sent.length, 1)
      assert.equal(sent[0]?.[0], 'oc_schedule')
      assert.match(sent[0]?.[1] ?? '', /已执行/)
      assert.match(sent[0]?.[1] ?? '', /执行结果/)
      const completed = await scheduler.list('oc_schedule')
      assert.equal(completed[0]?.status, 'completed')
      assert.equal(completed[0]?.lastStatus, 'completed')
      assert.equal(completed[0]?.lastResult, '执行结果')
      assert.equal(completed[0]?.lastTriggerKey, `${created.id}:2026-12-30T01:00:00.000Z`)

      await scheduler.tick(new Date('2026-12-30T02:00:00.000Z'))
      await scheduler.waitForIdle()
      assert.equal(executor.calls.length, 1)

      const restarted = new Scheduler({
        store: new ScheduleStore(file),
        executor: executor.executor,
        defaultTimezone: 'Asia/Shanghai',
        tickMs: 60_000,
        catchUpGraceMs: 120_000,
        now: () => current.now,
      })
      try {
        await restarted.start(sendText)
        await restarted.waitForIdle()
        assert.equal(executor.calls.length, 1)
        assert.equal((await restarted.list())[0]?.status, 'completed')
      } finally {
        restarted.stop()
        await restarted.waitForIdle()
      }
    } finally {
      scheduler.stop()
      await scheduler.waitForIdle()
    }
  })
})

test('daily plans use their stored time zone, advance after firing, and do not repeat after restart', { timeout: 10_000 }, async () => {
  await withTemp(async (directory) => {
    const file = path.join(directory, 'schedules.json')
    const current = { now: new Date('2026-12-29T00:00:00.000Z') }
    const executor = recorderExecutor()
    const sent: Array<[string, string]> = []
    const sendText = async (chatId: string, text: string): Promise<void> => {
      sent.push([chatId, text])
    }
    const scheduler = new Scheduler({
      store: new ScheduleStore(file),
      executor: executor.executor,
      defaultTimezone: 'Asia/Shanghai',
      tickMs: 60_000,
      catchUpGraceMs: 120_000,
      now: () => current.now,
    })
    try {
      await scheduler.start(sendText)
      const created = await scheduler.create({
        chatId: 'oc_schedule',
        backend: 'dsh',
        timezone: 'America/New_York',
        catchUp: false,
        timing: { kind: 'daily', localTime: '09:00' },
        instruction: '检查测试状态',
      })
      assert.equal(created.kind, 'daily')
      assert.equal(created.dailyTime, '09:00')
      assert.equal(created.nextRunAt, '2026-12-29T14:00:00.000Z')

      current.now = new Date('2026-12-29T14:00:10.000Z')
      await scheduler.tick(current.now)
      await scheduler.waitForIdle()
      assert.equal(executor.calls.length, 1)
      const after = (await scheduler.list())[0]
      assert.equal(after?.status, 'active')
      assert.equal(after?.nextRunAt, '2026-12-30T14:00:00.000Z')
      assert.equal(after?.lastStatus, 'completed')

      await scheduler.tick(new Date('2026-12-29T15:00:00.000Z'))
      await scheduler.waitForIdle()
      assert.equal(executor.calls.length, 1)

      const restarted = new Scheduler({
        store: new ScheduleStore(file),
        executor: executor.executor,
        defaultTimezone: 'Asia/Shanghai',
        tickMs: 60_000,
        catchUpGraceMs: 120_000,
        now: () => current.now,
      })
      try {
        await restarted.start(sendText)
        await restarted.waitForIdle()
        assert.equal(executor.calls.length, 1)
        assert.equal((await restarted.list())[0]?.status, 'active')
      } finally {
        restarted.stop()
        await restarted.waitForIdle()
      }
    } finally {
      scheduler.stop()
      await scheduler.waitForIdle()
    }
  })
})

test('group-thread plans keep their reply target and send the final result to that thread', { timeout: 10_000 }, async () => {
  await withTemp(async (directory) => {
    const file = path.join(directory, 'schedules.json')
    const current = { now: new Date('2026-12-29T00:00:00.000Z') }
    const executor = recorderExecutor()
    const sent: Array<{
      chatId: string
      text: string
      target: unknown
    }> = []
    const sendText: ScheduleSendText = async (chatId, text, target) => {
      sent.push({ chatId, text, target })
    }
    const scheduler = new Scheduler({
      store: new ScheduleStore(file),
      executor: executor.executor,
      defaultTimezone: 'Asia/Shanghai',
      tickMs: 60_000,
      catchUpGraceMs: 120_000,
      now: () => current.now,
    })
    try {
      await scheduler.start(sendText)
      const created = await scheduler.create(
        onceRequest({
          chatId: 'oc_group',
          chatType: 'group',
          threadId: 'omt_schedule',
          sourceMessageId: 'om_schedule_command',
        }),
      )
      assert.equal(created.chatType, 'group')
      assert.equal(created.threadId, 'omt_schedule')
      assert.equal(created.sourceMessageId, 'om_schedule_command')

      current.now = new Date('2026-12-30T01:00:10.000Z')
      await scheduler.tick(current.now)
      await scheduler.waitForIdle()

      assert.equal(sent.length, 1)
      assert.equal(sent[0]?.chatId, 'oc_group')
      assert.match(sent[0]?.text ?? '', /已执行/)
      assert.deepEqual(sent[0]?.target, {
        chatType: 'group',
        threadId: 'omt_schedule',
        sourceMessageId: 'om_schedule_command',
      })

      const restarted = new Scheduler({
        store: new ScheduleStore(file),
        executor: executor.executor,
        defaultTimezone: 'Asia/Shanghai',
        tickMs: 60_000,
        catchUpGraceMs: 120_000,
        now: () => current.now,
      })
      try {
        await restarted.start(sendText)
        const [record] = await restarted.list('oc_group', 'omt_schedule')
        assert.equal(record?.chatType, 'group')
        assert.equal(record?.threadId, 'omt_schedule')
        assert.equal(record?.sourceMessageId, 'om_schedule_command')
      } finally {
        restarted.stop()
        await restarted.waitForIdle()
      }
    } finally {
      scheduler.stop()
      await scheduler.waitForIdle()
    }
  })
})

test('deleting a plan prevents future firing', async () => {
  await withTemp(async (directory) => {
    const file = path.join(directory, 'schedules.json')
    const current = { now: new Date('2026-12-29T00:00:00.000Z') }
    const executor = recorderExecutor()
    const scheduler = new Scheduler({
      store: new ScheduleStore(file),
      executor: executor.executor,
      defaultTimezone: 'Asia/Shanghai',
      tickMs: 60_000,
      catchUpGraceMs: 120_000,
      now: () => current.now,
    })
    try {
      await scheduler.start(async () => {})
      const created = await scheduler.create(onceRequest())
      assert.equal(await scheduler.remove(created.id, 'oc_other'), false)
      assert.equal(await scheduler.remove(created.id, 'oc_schedule'), true)
      assert.equal(await scheduler.remove(created.id, 'oc_schedule'), false)
      current.now = new Date('2026-12-30T01:00:30.000Z')
      await scheduler.tick(current.now)
      await scheduler.waitForIdle()
      assert.deepEqual(executor.calls, [])
      assert.deepEqual(await scheduler.list(), [])
    } finally {
      scheduler.stop()
    }
  })
})

test('plans with an invalid stored next run fail safely and daily plans recover', { timeout: 10_000 }, async () => {
  await withTemp(async (directory) => {
    const file = path.join(directory, 'schedules.json')
    const seed = new ScheduleStore(file)
    await seed.upsert({
      id: 'schedule-bad-once',
      chatId: 'oc_schedule',
      kind: 'once',
      backend: 'dsh',
      instruction: '损坏的一次性时间',
      timezone: 'Asia/Shanghai',
      runAt: '2026-12-29T01:00:00.000Z',
      nextRunAt: 'not-a-date',
      status: 'active',
      catchUp: false,
      createdAt: '2026-12-29T00:00:00.000Z',
      updatedAt: '2026-12-29T00:00:00.000Z',
    })
    await seed.upsert({
      id: 'schedule-bad-daily',
      chatId: 'oc_schedule',
      kind: 'daily',
      backend: 'dsh',
      instruction: '损坏的每日时间',
      timezone: 'Asia/Shanghai',
      dailyTime: '09:00',
      nextRunAt: 'not-a-date',
      status: 'active',
      catchUp: false,
      createdAt: '2026-12-29T00:00:00.000Z',
      updatedAt: '2026-12-29T00:00:00.000Z',
    })
    const calls: string[] = []
    const scheduler = new Scheduler({
      store: new ScheduleStore(file),
      executor: async (record) => {
        calls.push(record.id)
        return { status: 'completed', result: '不应执行', alreadySent: false }
      },
      defaultTimezone: 'Asia/Shanghai',
      tickMs: 60_000,
      catchUpGraceMs: 120_000,
      now: () => new Date('2026-12-29T00:00:00.000Z'),
    })
    try {
      await scheduler.start(async () => {})
      await scheduler.waitForIdle()

      assert.deepEqual(calls, [])
      const records = new Map((await scheduler.list()).map((record) => [record.id, record]))
      const once = records.get('schedule-bad-once')
      assert.equal(once?.status, 'failed')
      assert.equal(once?.lastStatus, 'failed')
      assert.equal(once?.nextRunAt, undefined)
      assert.match(once?.lastError ?? '', /下次触发时间无效/)

      const daily = records.get('schedule-bad-daily')
      assert.equal(daily?.status, 'active')
      assert.equal(daily?.lastStatus, 'failed')
      assert.equal(daily?.nextRunAt, '2026-12-29T01:00:00.000Z')
      assert.match(daily?.lastError ?? '', /下次触发时间无效/)
    } finally {
      scheduler.stop()
      await scheduler.waitForIdle()
    }
  })
})

test('missed plans are skipped unless catch-up was explicitly enabled', { timeout: 10_000 }, async () => {
  await withTemp(async (directory) => {
    const file = path.join(directory, 'schedules.json')
    const current = { now: new Date('2026-12-29T00:00:00.000Z') }
    const executor = recorderExecutor()
    const scheduler = new Scheduler({
      store: new ScheduleStore(file),
      executor: executor.executor,
      defaultTimezone: 'Asia/Shanghai',
      tickMs: 60_000,
      catchUpGraceMs: 60_000,
      now: () => current.now,
    })
    try {
      await scheduler.start(async () => {})
      const skipped = await scheduler.create(
        onceRequest({
          instruction: '不补执行',
          timing: { kind: 'once', localDate: '2026-12-30', localTime: '09:00' },
        }),
      )
      const caughtUp = await scheduler.create(
        onceRequest({
          catchUp: true,
          instruction: '允许补执行',
          timing: { kind: 'once', localDate: '2026-12-30', localTime: '10:00' },
        }),
      )
      current.now = new Date('2026-12-30T03:00:00.000Z')
      await scheduler.tick(current.now)
      await scheduler.waitForIdle()
      assert.deepEqual(executor.calls, [caughtUp.id])
      const records = new Map((await scheduler.list()).map((record) => [record.id, record]))
      assert.equal(records.get(skipped.id)?.status, 'missed')
      assert.equal(records.get(skipped.id)?.lastStatus, 'skipped')
      assert.equal(records.get(caughtUp.id)?.status, 'completed')
    } finally {
      scheduler.stop()
      await scheduler.waitForIdle()
    }
  })
})

test('restart marks an in-progress occurrence failed without rerunning, and notification failures keep results', { timeout: 10_000 }, async () => {
  await withTemp(async (directory) => {
    const file = path.join(directory, 'schedules.json')
    const seed = new ScheduleStore(file)
    await seed.upsert({
      id: 'schedule-running',
      chatId: 'oc_schedule',
      kind: 'once',
      backend: 'dsh',
      instruction: '运行中断',
      timezone: 'Asia/Shanghai',
      runAt: '2026-12-29T01:00:00.000Z',
      status: 'running',
      catchUp: false,
      createdAt: '2026-12-29T00:00:00.000Z',
      updatedAt: '2026-12-29T00:59:00.000Z',
      lastTriggerKey: 'schedule-running:2026-12-29T01:00:00.000Z',
      lastScheduledFor: '2026-12-29T01:00:00.000Z',
      lastStatus: 'running',
    })
    const calls: string[] = []
    const scheduler = new Scheduler({
      store: new ScheduleStore(file),
      executor: async (schedule) => {
        calls.push(schedule.id)
        return { status: 'completed', result: '结果应保留', alreadySent: false }
      },
      defaultTimezone: 'Asia/Shanghai',
      tickMs: 60_000,
      catchUpGraceMs: 120_000,
      now: () => new Date('2026-12-29T02:00:00.000Z'),
    })
    try {
      await scheduler.start(async () => {})
      await scheduler.waitForIdle()
      assert.deepEqual(calls, [])
      const interrupted = await scheduler.list()
      assert.equal(interrupted[0]?.status, 'failed')
      assert.equal(interrupted[0]?.lastStatus, 'failed')
      assert.match(interrupted[0]?.lastError ?? '', /重启/)
    } finally {
      scheduler.stop()
      await scheduler.waitForIdle()
    }
  })
})

test('a send failure during schedule notification does not erase the recorded result', { timeout: 10_000 }, async () => {
  await withTemp(async (directory) => {
    const file = path.join(directory, 'schedules.json')
    const current = { now: new Date('2026-12-29T00:00:00.000Z') }
    const logs: string[] = []
    const scheduler = new Scheduler({
      store: new ScheduleStore(file),
      executor: async () => ({ status: 'completed', result: '结果仍保留', alreadySent: false }),
      defaultTimezone: 'Asia/Shanghai',
      tickMs: 60_000,
      catchUpGraceMs: 120_000,
      now: () => current.now,
      logger: {
        info: (line) => logs.push(line),
        warn: (line) => logs.push(line),
        error: (line) => logs.push(line),
      },
    })
    try {
      await scheduler.start(async () => {
        throw new Error('private-send-error')
      })
      await scheduler.create(onceRequest())
      current.now = new Date('2026-12-30T01:00:10.000Z')
      await scheduler.tick(current.now)
      await scheduler.waitForIdle()
      const record = (await scheduler.list())[0]
      assert.equal(record?.status, 'completed')
      assert.equal(record?.lastResult, '结果仍保留')
      assert.match(logs.join('\n'), /发送定时任务结果失败：Error/)
      assert.doesNotMatch(logs.join('\n'), /private-send-error/)
    } finally {
      scheduler.stop()
      await scheduler.waitForIdle()
    }
  })
})
