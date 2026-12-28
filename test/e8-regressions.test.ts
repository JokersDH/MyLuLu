import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import type { DshAskCallOptions, Ask } from '../src/agents/dsh/index.js'
import type { Incoming, SendText } from '../src/channels/feishu.js'
import { MemoryStore } from '../src/memory/store.js'
import {
  GROUP_MEMORY_PRIVATE_REPLY,
  createDshHandler,
  type DshRuntimeDeps,
} from '../src/runtime/bot.js'
import { ConversationQueue } from '../src/runtime/conversation-queue.js'
import type { Sessions } from '../src/runtime/session.js'
import { createScheduleExecutor } from '../src/schedules/executor.js'
import { Scheduler } from '../src/schedules/scheduler.js'
import { ScheduleStore } from '../src/schedules/store.js'
import type {
  ScheduleCreateRequest,
  ScheduleExecutionResult,
  ScheduleRecord,
} from '../src/schedules/types.js'

const PRIVATE_MARKER = 'PRIVATE-MEMORY-E8-ONLY'
const GROUP_WORK_DIR = '/tmp/mylulu-group-work-placeholder'

async function withTemp(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mylulu-e8-'))
  try {
    await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

function deferred<T = void>(): {
  promise: Promise<T>
  resolve: (value: T) => void
} {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function memorySessions(values = new Map<string, string>()): Sessions {
  return {
    async get(key) {
      return values.get(key)
    },
    async set(key, sessionId) {
      values.set(key, sessionId)
    },
    async clear(key) {
      values.delete(key)
    },
  }
}

function incoming(overrides: Partial<Incoming>): Incoming {
  return {
    chatId: 'oc_private',
    messageId: `om_${Math.random()}`,
    text: '你好',
    ...overrides,
  }
}

function dshSchedule(overrides: Partial<ScheduleRecord> = {}): ScheduleRecord {
  return {
    id: 'schedule-1',
    chatId: 'oc_one',
    kind: 'once',
    backend: 'dsh',
    instruction: '定时检查',
    timezone: 'Asia/Shanghai',
    status: 'active',
    catchUp: false,
    createdAt: '2026-12-29T00:00:00.000Z',
    updatedAt: '2026-12-29T00:00:00.000Z',
    ...overrides,
  }
}

function onceRequest(overrides: Partial<ScheduleCreateRequest> = {}): ScheduleCreateRequest {
  return {
    chatId: 'oc_group',
    backend: 'dsh',
    timezone: 'Asia/Shanghai',
    catchUp: false,
    timing: { kind: 'once', localDate: '2026-12-30', localTime: '09:00' },
    instruction: '生成昨日工作摘要',
    ...overrides,
  }
}

test('E8.1 group memory commands stay private and group turns omit MEMORY.md', async () => {
  await withTemp(async (directory) => {
    const store = new MemoryStore(directory)
    await store.initialize()
    await writeFile(
      path.join(directory, 'MEMORY.md'),
      `# MyLuLu 长期记忆\n\n- ${PRIVATE_MARKER}\n`,
      'utf8',
    )

    const memoryCalls = { loadContext: 0, loadSoul: 0, remember: 0, forget: 0 }
    const memory = {
      async loadContext() {
        memoryCalls.loadContext += 1
        return store.loadContext()
      },
      async loadSoul() {
        memoryCalls.loadSoul += 1
        return store.loadSoul()
      },
      remember(content: string) {
        memoryCalls.remember += 1
        return store.remember(content)
      },
      forget(content: string) {
        memoryCalls.forget += 1
        return store.forget(content)
      },
    }

    const values = new Map<string, string>()
    const privatePrompts: string[] = []
    const groupPrompts: string[] = []
    const plainOptions: Array<DshAskCallOptions | undefined> = []
    const ask: Ask = async (text, sessionId) => {
      privatePrompts.push(text)
      return { text: '私聊回答', sessionId: sessionId ?? 'session-private' }
    }
    const plainAsk: Ask = async (text, sessionId, options) => {
      groupPrompts.push(text)
      plainOptions.push(options)
      return { text: '群聊回答', sessionId: sessionId ?? 'session-group' }
    }
    const deps: DshRuntimeDeps = {
      ask,
      plainAsk,
      memory: memory as never,
      sessions: memorySessions(values),
      groupWorkingDirectory: GROUP_WORK_DIR,
      conversationQueue: new ConversationQueue(),
    }
    const handler = createDshHandler(deps)
    const replies: string[] = []
    const sendText: SendText = async (_chatId, text) => {
      replies.push(text)
    }

    // Private chat can still store and read its own memory.
    await handler(incoming({ text: '/remember 私聊偏好' }), sendText)
    assert.match(replies.at(-1) ?? '', /已记住/)

    // Group commands never call the memory store and never mutate the file.
    for (const text of [
      '/memory',
      '/remember 群聊不应保存',
      '/forget 私聊偏好',
      `/forget ${PRIVATE_MARKER}`,
    ]) {
      await handler(
        incoming({ chatId: 'oc_group', chatType: 'group', text }),
        sendText,
      )
      assert.equal(replies.at(-1), GROUP_MEMORY_PRIVATE_REPLY)
    }
    assert.deepEqual(memoryCalls, {
      loadContext: 0,
      loadSoul: 0,
      remember: 1,
      forget: 0,
    })
    const saved = await readFile(path.join(directory, 'MEMORY.md'), 'utf8')
    assert.match(saved, /私聊偏好/)
    assert.doesNotMatch(saved, /群聊不应保存/)
    assert.equal(privatePrompts.length, 0)
    assert.equal(groupPrompts.length, 0)

    // A normal group turn reads only SOUL.md and uses the v2 group session key.
    await handler(
      incoming({ chatId: 'oc_group', chatType: 'group', threadId: 'omt_a', text: '群里提问' }),
      sendText,
    )
    assert.equal(privatePrompts.length, 0)
    assert.equal(groupPrompts.length, 1)
    assert.doesNotMatch(groupPrompts[0] ?? '', new RegExp(PRIVATE_MARKER))
    assert.doesNotMatch(groupPrompts[0] ?? '', /<MEMORY\.md>/)
    assert.match(groupPrompts[0] ?? '', /群里提问/)
    assert.match(groupPrompts[0] ?? '', /MyLuLu/)
    assert.equal(plainOptions[0]?.workingDirectory, GROUP_WORK_DIR)
    assert.equal(values.get('group:v2:oc_group:thread:omt_a'), 'session-group')
    assert.deepEqual(memoryCalls, {
      loadContext: 0,
      loadSoul: 1,
      remember: 1,
      forget: 0,
    })

    // Private turns still include MEMORY.md and use the unchanged private key.
    await handler(incoming({ text: '私聊提问' }), sendText)
    assert.equal(privatePrompts.length, 1)
    assert.match(privatePrompts[0] ?? '', new RegExp(PRIVATE_MARKER))
    assert.match(privatePrompts[0] ?? '', /<MEMORY\.md>/)
    assert.equal(values.get('oc_private'), 'session-private')
    assert.equal(values.get('group:v2:oc_group:thread:omt_a'), 'session-group')
  })
})

test('E8.1 scheduled group DSH turns use plainAsk, no private memory and the group v2 key', async () => {
  await withTemp(async (directory) => {
    const store = new MemoryStore(directory)
    await store.initialize()
    await writeFile(
      path.join(directory, 'MEMORY.md'),
      `# MyLuLu 长期记忆\n\n- ${PRIVATE_MARKER}\n`,
      'utf8',
    )
    const values = new Map<string, string>()
    const privateCalls: string[] = []
    const groupCalls: Array<{ text: string; sessionId: string | undefined; options: DshAskCallOptions | undefined }> = []
    const deps: DshRuntimeDeps = {
      ask: async (text) => {
        privateCalls.push(text)
        return { text: '不应调用', sessionId: 'session-private' }
      },
      plainAsk: async (text, sessionId, options) => {
        groupCalls.push({ text, sessionId, options })
        return { text: '群定时结果', sessionId: 'session-group-schedule' }
      },
      memory: store,
      sessions: memorySessions(values),
      groupWorkingDirectory: GROUP_WORK_DIR,
      conversationQueue: new ConversationQueue(),
    }
    const executor = createScheduleExecutor(deps)
    const sent: Array<{ chatId: string; text: string; target: unknown }> = []
    const result = await executor(
      dshSchedule({
        chatId: 'oc_group',
        chatType: 'group',
        threadId: 'omt_schedule',
        sourceMessageId: 'om_schedule_command',
        instruction: '定时群任务',
      }),
      async (chatId, text, target) => {
        sent.push({ chatId, text, target })
      },
    )

    assert.deepEqual(result, {
      status: 'completed',
      result: '群定时结果',
      alreadySent: true,
    })
    assert.equal(privateCalls.length, 0)
    assert.equal(groupCalls.length, 1)
    assert.doesNotMatch(groupCalls[0]?.text ?? '', new RegExp(PRIVATE_MARKER))
    assert.doesNotMatch(groupCalls[0]?.text ?? '', /<MEMORY\.md>/)
    assert.match(groupCalls[0]?.text ?? '', /定时群任务/)
    assert.equal(groupCalls[0]?.sessionId, undefined)
    assert.equal(groupCalls[0]?.options?.workingDirectory, GROUP_WORK_DIR)
    assert.equal(
      values.get('group:v2:oc_group:thread:omt_schedule'),
      'session-group-schedule',
    )
    assert.deepEqual(sent, [
      {
        chatId: 'oc_group',
        text: '群定时结果',
        target: {
          chatType: 'group',
          threadId: 'omt_schedule',
          sourceMessageId: 'om_schedule_command',
        },
      },
    ])
  })
})

test('E8.2 /new queued during a scheduled DSH turn clears the session that turn stored', async () => {
  const values = new Map<string, string>([['oc_race', 'session-old']])
  const scheduledStarted = deferred()
  const releaseScheduled = deferred()
  const plainCalls: Array<{ text: string; sessionId: string | undefined }> = []
  const askCalls: Array<{ text: string; sessionId: string | undefined }> = []
  const queue = new ConversationQueue()
  const deps: DshRuntimeDeps = {
    ask: async (text, sessionId) => {
      askCalls.push({ text, sessionId })
      return { text: '私聊回答', sessionId: sessionId ?? 'session-next' }
    },
    plainAsk: async (text, sessionId) => {
      plainCalls.push({ text, sessionId })
      scheduledStarted.resolve()
      await releaseScheduled.promise
      return { text: '定时完成', sessionId: 'session-from-schedule' }
    },
    sessions: memorySessions(values),
    conversationQueue: queue,
  }
  const executor = createScheduleExecutor(deps)
  const handler = createDshHandler(deps)

  const scheduled = executor(
    dshSchedule({ chatId: 'oc_race', instruction: '定时轮次' }),
    async () => {},
  )
  await scheduledStarted.promise

  const replies: string[] = []
  const reset = handler(
    incoming({ chatId: 'oc_race', text: '/new' }),
    async (_chatId, text) => {
      replies.push(text)
    },
  )
  // /new waits behind the scheduled turn instead of clearing mid-flight.
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(values.get('oc_race'), 'session-old')
  assert.equal(replies.length, 0)

  releaseScheduled.resolve()
  await scheduled
  await reset
  assert.equal(replies.length, 1)
  assert.match(replies[0] ?? '', /已开启新对话/)
  assert.equal(values.has('oc_race'), false)
  assert.equal(plainCalls.length, 1)
  assert.equal(plainCalls[0]?.sessionId, 'session-old')
  assert.match(plainCalls[0]?.text ?? '', /定时轮次/)

  await handler(incoming({ chatId: 'oc_race', text: '下一句' }), async () => {})
  assert.equal(askCalls.length, 1)
  assert.equal(askCalls[0]?.sessionId, undefined)
  assert.match(askCalls[0]?.text ?? '', /下一句/)
})

test('E8.2 shared queue serializes scheduled and manual turns per conversation but not across conversations', { timeout: 10_000 }, async () => {
  const events: string[] = []
  const scheduledStarted = deferred()
  const releaseScheduled = deferred()
  const queue = new ConversationQueue()
  const deps: DshRuntimeDeps = {
    ask: async (text, sessionId) => {
      events.push(`manual:${text}`)
      return { text: `手动:${text}`, sessionId: sessionId ?? 'session-manual' }
    },
    plainAsk: async (text) => {
      events.push('scheduled:start')
      scheduledStarted.resolve()
      await releaseScheduled.promise
      events.push('scheduled:end')
      return { text: '定时完成', sessionId: 'session-schedule' }
    },
    sessions: memorySessions(),
    conversationQueue: queue,
  }
  const executor = createScheduleExecutor(deps)
  const handler = createDshHandler(deps)
  const delivered: string[] = []
  const sendText: SendText = async (_chatId, text) => {
    delivered.push(text)
  }

  const scheduled = executor(
    dshSchedule({ chatId: 'oc_shared', instruction: '定时' }),
    sendText,
  )
  await scheduledStarted.promise

  const sameConversation = handler(
    incoming({ chatId: 'oc_shared', text: '同会话手动' }),
    sendText,
  )
  const otherConversation = handler(
    incoming({ chatId: 'oc_other', text: '其他会话' }),
    sendText,
  )
  await new Promise((resolve) => setTimeout(resolve, 20))
  // The other conversation is not blocked by the paused scheduled turn.
  assert.ok(delivered.includes('手动:其他会话'))
  assert.ok(!delivered.includes('手动:同会话手动'))
  releaseScheduled.resolve()
  await Promise.all([scheduled, sameConversation, otherConversation])
  assert.ok(delivered.includes('手动:同会话手动'))
  assert.ok(delivered.includes('定时完成'))
  assert.ok(events.indexOf('scheduled:end') < events.indexOf('manual:同会话手动'))
})

test('E8.2 a failed scheduled turn does not block the next turn in the same conversation', async () => {
  const queue = new ConversationQueue()
  let plainCalls = 0
  const deps: DshRuntimeDeps = {
    ask: async () => ({ text: '恢复后的回答', sessionId: 'session-recovered' }),
    plainAsk: async () => {
      plainCalls += 1
      throw new Error('scheduled failure')
    },
    sessions: memorySessions(),
    conversationQueue: queue,
  }
  const executor = createScheduleExecutor(deps)
  const handler = createDshHandler(deps)
  const replies: string[] = []
  const sendText: SendText = async (_chatId, text) => {
    replies.push(text)
  }

  const result: ScheduleExecutionResult = await executor(
    dshSchedule({ chatId: 'oc_fail', instruction: '失败轮次' }),
    sendText,
  )
  assert.equal(result.status, 'failed')
  assert.equal(plainCalls, 1)

  await handler(incoming({ chatId: 'oc_fail', text: '继续' }), sendText)
  assert.ok(replies.includes('恢复后的回答'))
})

test('E8.3 plans are isolated per chat and thread, survive restart, and tick still fires all due plans', { timeout: 10_000 }, async () => {
  await withTemp(async (directory) => {
    const file = path.join(directory, 'schedules.json')
    const current = { now: new Date('2026-12-29T00:00:00.000Z') }
    const fired: string[] = []
    const executor = async (schedule: ScheduleRecord): Promise<ScheduleExecutionResult> => {
      fired.push(schedule.id)
      return { status: 'completed', result: `结果:${schedule.instruction}`, alreadySent: false }
    }
    const makeScheduler = () =>
      new Scheduler({
        store: new ScheduleStore(file),
        executor,
        defaultTimezone: 'Asia/Shanghai',
        tickMs: 60_000,
        catchUpGraceMs: 120_000,
        now: () => current.now,
      })

    const scheduler = makeScheduler()
    const sent: Array<{ chatId: string; text: string; target: unknown }> = []
    const sendText = async (
      chatId: string,
      text: string,
      target?: unknown,
    ): Promise<void> => {
      sent.push({ chatId, text, target })
    }
    const handler = createDshHandler({
      ask: async () => ({ text: 'DSH', sessionId: 'session-one' }),
      sessions: memorySessions(),
      schedules: scheduler,
      scheduleTimezone: 'Asia/Shanghai',
      conversationQueue: new ConversationQueue(),
    })
    const replies: string[] = []
    const sendReply: SendText = async (_chatId, text) => {
      replies.push(text)
    }
    const groupMessage = (threadId: string | undefined, text: string): Incoming =>
      incoming({
        chatId: 'oc_group',
        chatType: 'group',
        ...(threadId ? { threadId } : {}),
        text,
      })

    let planAId = ''
    let planBId = ''
    let rootPlanId = ''
    let privatePlanId = ''
    try {
      await scheduler.start(sendText)
      const planA = await scheduler.create(
        onceRequest({
          chatId: 'oc_group',
          chatType: 'group',
          threadId: 'omt_a',
          sourceMessageId: 'om_a',
          instruction: 'A-THREAD-PLAN',
        }),
      )
      const planB = await scheduler.create(
        onceRequest({
          chatId: 'oc_group',
          chatType: 'group',
          threadId: 'omt_b',
          sourceMessageId: 'om_b',
          instruction: 'B-THREAD-PLAN',
        }),
      )
      const rootPlan = await scheduler.create(
        onceRequest({ chatId: 'oc_group', chatType: 'group', instruction: 'ROOT-PLAN' }),
      )
      const privatePlan = await scheduler.create(
        onceRequest({ chatId: 'oc_private', instruction: 'PRIVATE-PLAN' }),
      )
      planAId = planA.id
      planBId = planB.id
      rootPlanId = rootPlan.id
      privatePlanId = privatePlan.id

      assert.deepEqual(
        (await scheduler.list('oc_group', 'omt_a')).map((record) => record.id),
        [planA.id],
      )
      assert.deepEqual(
        (await scheduler.list('oc_group', 'omt_b')).map((record) => record.id),
        [planB.id],
      )
      assert.deepEqual(
        (await scheduler.list('oc_group')).map((record) => record.id),
        [rootPlan.id],
      )
      assert.deepEqual(
        (await scheduler.list('oc_private')).map((record) => record.id),
        [privatePlan.id],
      )

      // Thread B lists only its own plan.
      await handler(groupMessage('omt_b', '/schedules'), sendReply)
      assert.match(replies.at(-1) ?? '', new RegExp(planB.id))
      assert.doesNotMatch(replies.at(-1) ?? '', new RegExp(planA.id))
      assert.doesNotMatch(replies.at(-1) ?? '', new RegExp(rootPlan.id))
      assert.doesNotMatch(replies.at(-1) ?? '', new RegExp(privatePlan.id))

      // The group root timeline cannot see or delete thread plans either.
      await handler(groupMessage(undefined, '/schedules'), sendReply)
      assert.match(replies.at(-1) ?? '', new RegExp(rootPlan.id))
      assert.doesNotMatch(replies.at(-1) ?? '', new RegExp(planA.id))
      await handler(groupMessage(undefined, `/unschedule ${planA.id}`), sendReply)
      assert.equal(replies.at(-1), '没有找到这个计划。')
      await handler(groupMessage('omt_b', `/unschedule ${planA.id}`), sendReply)
      assert.equal(replies.at(-1), '没有找到这个计划。')
      await handler(
        incoming({ chatId: 'oc_private', text: `/unschedule ${planA.id}` }),
        sendReply,
      )
      assert.equal(replies.at(-1), '没有找到这个计划。')
      assert.equal((await scheduler.list('oc_group', 'omt_a')).length, 1)
    } finally {
      scheduler.stop()
      await scheduler.waitForIdle()
    }

    // Restart: thread A still sees and can delete its plan.
    const restarted = makeScheduler()
    const restartedHandler = createDshHandler({
      ask: async () => ({ text: 'DSH', sessionId: 'session-one' }),
      sessions: memorySessions(),
      schedules: restarted,
      scheduleTimezone: 'Asia/Shanghai',
      conversationQueue: new ConversationQueue(),
    })
    const restartedReplies: string[] = []
    const restartedSend: SendText = async (_chatId, text) => {
      restartedReplies.push(text)
    }
    try {
      await restarted.start(sendText)
      await restartedHandler(groupMessage('omt_a', '/schedules'), restartedSend)
      assert.match(restartedReplies.at(-1) ?? '', /A-THREAD-PLAN/)
      assert.equal((await restarted.list('oc_group', 'omt_a')).length, 1)

      // Internal tick still scans every due plan regardless of chat/thread.
      current.now = new Date('2026-12-30T01:00:10.000Z')
      await restarted.tick(current.now)
      await restarted.waitForIdle()
      assert.deepEqual([...fired].sort(), [planAId, planBId, rootPlanId, privatePlanId].sort())
      assert.equal(sent.length, 4)
      assert.ok(
        sent.some(
          (item) =>
            item.chatId === 'oc_group' &&
            item.text.includes('A-THREAD-PLAN') &&
            (item.target as { threadId?: string } | undefined)?.threadId === 'omt_a',
        ),
      )

      await restartedHandler(groupMessage('omt_a', `/unschedule ${planAId}`), restartedSend)
      assert.equal(restartedReplies.at(-1), `已删除定时计划 ${planAId}。`)
      assert.deepEqual(await restarted.list('oc_group', 'omt_a'), [])
      assert.equal((await restarted.list('oc_group', 'omt_b')).length, 1)
      assert.equal((await restarted.list('oc_private')).length, 1)
    } finally {
      restarted.stop()
      await restarted.waitForIdle()
    }
  })
})
