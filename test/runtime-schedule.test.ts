import assert from 'node:assert/strict'
import test from 'node:test'

import type { Incoming, SendText } from '../src/channels/feishu.js'
import { createDshHandler } from '../src/runtime/bot.js'
import {
  ScheduleError,
  type ScheduleCreateRequest,
  type ScheduleManager,
  type ScheduleRecord,
} from '../src/schedules/types.js'

function incoming(chatId: string, text: string): Incoming {
  return { chatId, messageId: `om_${Math.random()}`, text }
}

class StubSchedules implements ScheduleManager {
  readonly createCalls: ScheduleCreateRequest[] = []
  readonly removeCalls: Array<{ id: string; chatId: string | undefined }> = []
  readonly records = new Map<string, ScheduleRecord>()
  createError: unknown
  private next = 0

  async create(request: ScheduleCreateRequest): Promise<ScheduleRecord> {
    this.createCalls.push(request)
    if (this.createError) throw this.createError
    this.next += 1
    const id = `schedule-${this.next}`
    const record: ScheduleRecord = {
      id,
      chatId: request.chatId,
      kind: request.timing.kind,
      backend: request.backend,
      instruction: request.instruction,
      timezone: request.timezone,
      status: 'active',
      catchUp: request.catchUp,
      createdAt: '2026-12-29T00:00:00.000Z',
      updatedAt: '2026-12-29T00:00:00.000Z',
      ...(request.projectPath ? { projectPath: request.projectPath } : {}),
      ...(request.timing.kind === 'once'
        ? { runAt: '2026-12-30T01:00:00.000Z', nextRunAt: '2026-12-30T01:00:00.000Z' }
        : { dailyTime: request.timing.localTime, nextRunAt: '2026-12-30T01:00:00.000Z' }),
    }
    this.records.set(id, record)
    return { ...record }
  }

  async list(chatId?: string): Promise<ScheduleRecord[]> {
    return [...this.records.values()]
      .filter((record) => chatId === undefined || record.chatId === chatId)
      .map((record) => ({ ...record }))
  }

  async remove(id: string, chatId?: string): Promise<boolean> {
    this.removeCalls.push({ id, chatId })
    const found = this.records.get(id)
    if (!found || (chatId !== undefined && found.chatId !== chatId)) return false
    this.records.delete(id)
    return true
  }
}

function createTestHandler(schedules?: ScheduleManager) {
  let askCalls = 0
  let sessionCalls = 0
  const logs: string[] = []
  const handler = createDshHandler({
    ask: async () => {
      askCalls += 1
      return { text: 'DSH', sessionId: 'session-one' }
    },
    sessions: {
      async get() {
        sessionCalls += 1
        return undefined
      },
      async set() {
        sessionCalls += 1
      },
      async clear() {
        sessionCalls += 1
      },
    },
    scheduleTimezone: 'Asia/Shanghai',
    ...(schedules ? { schedules } : {}),
    logger: {
      info: (line) => logs.push(line),
      warn: (line) => logs.push(line),
      error: (line) => logs.push(line),
    },
  })
  const sent: string[] = []
  const sendText: SendText = async (_chatId, text) => {
    sent.push(text)
  }
  return {
    handler,
    sent,
    logs,
    sendText,
    askCalls: () => askCalls,
    sessionCalls: () => sessionCalls,
  }
}

test('/schedule creates one-off and daily plans with default or explicit backends', async () => {
  const schedules = new StubSchedules()
  const testHandler = createTestHandler(schedules)

  await testHandler.handler(
    incoming('oc_one', '/schedule 2026-12-30 09:00 :: 生成昨日工作摘要'),
    testHandler.sendText,
  )
  const firstRequest = schedules.createCalls[0]
  assert.equal(firstRequest?.chatId, 'oc_one')
  assert.equal(firstRequest?.backend, 'dsh')
  assert.equal(firstRequest?.timezone, 'Asia/Shanghai')
  assert.equal(firstRequest?.catchUp, false)
  assert.deepEqual(firstRequest?.timing, {
    kind: 'once',
    localDate: '2026-12-30',
    localTime: '09:00',
  })
  assert.equal(firstRequest?.instruction, '生成昨日工作摘要')
  assert.match(firstRequest?.sourceMessageId ?? '', /^om_/)
  assert.match(testHandler.sent.at(-1) ?? '', /定时计划已创建/)
  assert.match(testHandler.sent.at(-1) ?? '', /schedule-1/)
  assert.match(testHandler.sent.at(-1) ?? '', /一次性 2026-12-30 09:00/)

  await testHandler.handler(
    incoming('oc_one', '/schedule daily 09:00 :: 检查 MyLuLu 的测试状态'),
    testHandler.sendText,
  )
  assert.equal(schedules.createCalls[1]?.timing.kind, 'daily')
  assert.equal(schedules.createCalls[1]?.instruction, '检查 MyLuLu 的测试状态')
  assert.match(testHandler.sent.at(-1) ?? '', /每日 09:00/)

  await testHandler.handler(
    incoming('oc_one', '/schedule backend=codex /repo daily 10:30 :: 检查测试'),
    testHandler.sendText,
  )
  assert.equal(schedules.createCalls[2]?.backend, 'codex')
  assert.equal(schedules.createCalls[2]?.projectPath, '/repo')
  assert.equal(schedules.createCalls[2]?.timing.kind, 'daily')

  await testHandler.handler(
    incoming(
      'oc_one',
      '/schedule project="/repo with spaces" backend=codex daily 11:00 :: 检查测试',
    ),
    testHandler.sendText,
  )
  assert.equal(schedules.createCalls[3]?.projectPath, '/repo with spaces')

  await testHandler.handler(
    incoming(
      'oc_one',
      '/schedule backend=codex daily 12:00 :: /task /repo :: 从任务命令解析项目',
    ),
    testHandler.sendText,
  )
  assert.equal(schedules.createCalls[4]?.projectPath, '/repo')
  assert.equal(schedules.createCalls[4]?.instruction, '从任务命令解析项目')

  await testHandler.handler(
    incoming('oc_one', '/schedule catchup=true 2026-12-30 13:00 :: 允许补执行'),
    testHandler.sendText,
  )
  assert.equal(schedules.createCalls[5]?.catchUp, true)

  assert.equal(testHandler.askCalls(), 0)
  assert.equal(testHandler.sessionCalls(), 0)
})

test('/schedule rejects invalid times, missing codex project and unknown backend without calling DSH', async () => {
  const schedules = new StubSchedules()
  const testHandler = createTestHandler(schedules)
  for (const text of [
    '/schedule',
    '/schedule daily 25:00 :: 时间错误',
    '/schedule backend=codex daily 09:00 :: 没有项目',
    '/schedule backend=unknown daily 09:00 :: 后端错误',
    '/schedule 2026-12-30 09:00 ::',
  ]) {
    await testHandler.handler(incoming('oc_one', text), testHandler.sendText)
  }
  assert.equal(schedules.createCalls.length, 0)
  assert.equal(testHandler.askCalls(), 0)
  assert.equal(testHandler.sessionCalls(), 0)
  assert.ok(testHandler.sent.some((line) => line.includes('/schedule')))
  assert.ok(testHandler.sent.some((line) => line.includes('backend=codex 需要项目路径')))
  assert.ok(testHandler.sent.some((line) => line.includes('不支持的定时任务后端')))
})

test('/schedule created in a group thread records the originating message and thread for replies', async () => {
  const schedules = new StubSchedules()
  const testHandler = createTestHandler(schedules)

  await testHandler.handler(
    {
      chatId: 'oc_group',
      messageId: 'om_schedule_source',
      text: '/schedule daily 09:00 :: 群线程定时检查',
      chatType: 'group',
      threadId: 'omt_schedule_thread',
    },
    testHandler.sendText,
  )

  assert.deepEqual(schedules.createCalls[0], {
    chatId: 'oc_group',
    backend: 'dsh',
    timezone: 'Asia/Shanghai',
    catchUp: false,
    timing: { kind: 'daily', localTime: '09:00' },
    instruction: '群线程定时检查',
    chatType: 'group',
    threadId: 'omt_schedule_thread',
    sourceMessageId: 'om_schedule_source',
  })
  assert.match(testHandler.sent.at(-1) ?? '', /定时计划已创建/)
  assert.equal(testHandler.askCalls(), 0)
})

test('/schedules lists only current chat and /unschedule removes only owned plans', async () => {
  const schedules = new StubSchedules()
  await schedules.create({
    chatId: 'oc_one',
    backend: 'dsh',
    timezone: 'Asia/Shanghai',
    catchUp: false,
    timing: { kind: 'daily', localTime: '09:00' },
    instruction: '当前聊天计划',
  })
  await schedules.create({
    chatId: 'oc_two',
    backend: 'dsh',
    timezone: 'Asia/Shanghai',
    catchUp: false,
    timing: { kind: 'daily', localTime: '10:00' },
    instruction: '其他聊天计划',
  })
  const testHandler = createTestHandler(schedules)

  await testHandler.handler(incoming('oc_one', '/schedules'), testHandler.sendText)
  assert.match(testHandler.sent.at(-1) ?? '', /schedule-1/)
  assert.match(testHandler.sent.at(-1) ?? '', /当前聊天计划/)
  assert.doesNotMatch(testHandler.sent.at(-1) ?? '', /schedule-2|其他聊天计划/)

  await testHandler.handler(incoming('oc_one', '/unschedule schedule-2'), testHandler.sendText)
  assert.equal(testHandler.sent.at(-1), '没有找到这个计划。')
  assert.equal(schedules.records.has('schedule-2'), true)

  await testHandler.handler(incoming('oc_one', '/unschedule schedule-1'), testHandler.sendText)
  assert.match(testHandler.sent.at(-1) ?? '', /已删除定时计划 schedule-1/)
  assert.equal(schedules.records.has('schedule-1'), false)
  assert.deepEqual(schedules.removeCalls.at(-1), { id: 'schedule-1', chatId: 'oc_one' })

  await testHandler.handler(incoming('oc_one', '/unschedule'), testHandler.sendText)
  assert.equal(testHandler.sent.at(-1), '用法：/unschedule <任务 ID>')

  await testHandler.handler(incoming('oc_empty', '/schedules'), testHandler.sendText)
  assert.equal(testHandler.sent.at(-1), '当前没有定时计划。')
  assert.equal(testHandler.askCalls(), 0)
  assert.equal(testHandler.sessionCalls(), 0)
})

test('schedule errors use safe replies and disabled scheduler never invokes DSH', async () => {
  const schedules = new StubSchedules()
  const testHandler = createTestHandler(schedules)
  schedules.createError = new ScheduleError('一次性计划时间必须晚于当前时间。')
  await testHandler.handler(
    incoming('oc_one', '/schedule 2020-01-01 00:00 :: 过去的时间'),
    testHandler.sendText,
  )
  assert.equal(testHandler.sent.at(-1), '一次性计划时间必须晚于当前时间。')

  schedules.createError = new Error('private-schedule-token')
  await testHandler.handler(
    incoming('oc_one', '/schedule daily 09:00 :: 私有错误'),
    testHandler.sendText,
  )
  assert.equal(testHandler.sent.at(-1), '定时任务操作失败，请稍后重试。')
  assert.doesNotMatch(testHandler.sent.join('\n'), /private-schedule-token/)
  assert.doesNotMatch(testHandler.logs.join('\n'), /private-schedule-token/)
  assert.equal(testHandler.askCalls(), 0)

  const disabled = createTestHandler()
  await disabled.handler(incoming('oc_one', '/schedules'), disabled.sendText)
  assert.equal(disabled.sent.at(-1), '定时任务未启用。')
  assert.equal(disabled.askCalls(), 0)
})
