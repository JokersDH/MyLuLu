import assert from 'node:assert/strict'
import test from 'node:test'

import type { SendText } from '../src/channels/feishu.js'
import { createScheduleExecutor } from '../src/schedules/executor.js'
import type { ScheduleRecord, ScheduleSendText } from '../src/schedules/types.js'
import type { WorkerManager, WorkerRequest, WorkerTask } from '../src/workers/types.js'

function schedule(overrides: Partial<ScheduleRecord> = {}): ScheduleRecord {
  return {
    id: 'schedule-one',
    chatId: 'oc_one',
    kind: 'daily',
    backend: 'dsh',
    instruction: '定时检查',
    timezone: 'Asia/Shanghai',
    dailyTime: '09:00',
    nextRunAt: '2026-12-30T01:00:00.000Z',
    status: 'active',
    catchUp: false,
    createdAt: '2026-12-29T00:00:00.000Z',
    updatedAt: '2026-12-29T00:00:00.000Z',
    ...overrides,
  }
}

function baseDeps(overrides: Record<string, unknown> = {}) {
  return {
    ask: async (text: string, sessionId?: string) => ({
      text: `DSH:${text}`,
      sessionId: sessionId ?? 'session-scheduled',
    }),
    sessions: {
      async get() {
        return 'session-existing'
      },
      async set() {},
      async clear() {},
    },
    ...overrides,
  }
}

test('schedule DSH executor reuses the normal DSH turn and sends the result to the original chat', async () => {
  const setCalls: Array<[string, string]> = []
  const deps = baseDeps({
    sessions: {
      async get() {
        return 'session-existing'
      },
      async set(chatId: string, sessionId: string) {
        setCalls.push([chatId, sessionId])
      },
      async clear() {},
    },
  })
  const executor = createScheduleExecutor({
    ...deps,
    workers: undefined as never,
  } as never)
  const sent: Array<[string, string]> = []
  const sendText: SendText = async (chatId, text) => {
    sent.push([chatId, text])
  }

  const result = await executor(schedule(), sendText)

  assert.deepEqual(result, {
    status: 'completed',
    result: 'DSH:定时检查',
    alreadySent: true,
  })
  assert.deepEqual(sent, [['oc_one', 'DSH:定时检查']])
  assert.deepEqual(setCalls, [['oc_one', 'session-existing']])
})

test('scheduled DSH turns use the group thread session key and reply target', async () => {
  const getKeys: string[] = []
  const setCalls: Array<[string, string]> = []
  const deps = baseDeps({
    sessions: {
      async get(key: string) {
        getKeys.push(key)
        return 'session-existing'
      },
      async set(key: string, sessionId: string) {
        setCalls.push([key, sessionId])
      },
      async clear() {},
    },
  })
  const executor = createScheduleExecutor(deps as never)
  const sent: Array<{ chatId: string; text: string; target: unknown }> = []
  const sendText: ScheduleSendText = async (chatId, text, target) => {
    sent.push({ chatId, text, target })
  }

  const result = await executor(
    schedule({
      chatType: 'group',
      threadId: 'omt_schedule',
      sourceMessageId: 'om_schedule_command',
    }),
    sendText,
  )

  assert.deepEqual(result, {
    status: 'completed',
    result: 'DSH:定时检查',
    alreadySent: true,
  })
  assert.deepEqual(getKeys, ['group:v2:oc_one:thread:omt_schedule'])
  assert.deepEqual(setCalls, [['group:v2:oc_one:thread:omt_schedule', 'session-existing']])
  assert.deepEqual(sent, [
    {
      chatId: 'oc_one',
      text: 'DSH:定时检查',
      target: {
        chatType: 'group',
        threadId: 'omt_schedule',
        sourceMessageId: 'om_schedule_command',
      },
    },
  ])
})

test('schedule executor triggers a Worker task, waits for completion, and lets the worker notifier send the final message', async () => {
  const calls: string[] = []
  const waitCalls: string[] = []
  const startedTask: WorkerTask = {
    id: 'task-scheduled',
    chatId: 'oc_one',
    projectPath: '/repo',
    worktreePath: '/worktrees/task-scheduled',
    instruction: '定时开发任务',
    backend: 'codex',
    status: 'running',
    createdAt: '2026-12-30T01:00:00.000Z',
  }
  const completedTask: WorkerTask = {
    ...startedTask,
    status: 'completed',
    result: 'Worker 完成结果',
    finishedAt: '2026-12-30T01:05:00.000Z',
  }
  const workers: WorkerManager = {
    async start(request) {
      calls.push(`${request.chatId}:${request.projectPath}:${request.backend}:${request.instruction}`)
      return startedTask
    },
    async list() {
      return []
    },
    async get() {
      return undefined
    },
    async stop() {
      return undefined
    },
    async waitForCompletion(id, chatId) {
      waitCalls.push(`${id}:${chatId}`)
      return completedTask
    },
  }
  const executor = createScheduleExecutor({
    ...baseDeps(),
    workers,
  })
  const sent: Array<[string, string]> = []
  const sendText: SendText = async (chatId, text) => {
    sent.push([chatId, text])
  }

  const result = await executor(
    schedule({
      backend: 'codex',
      projectPath: '/repo',
      instruction: '定时开发任务',
    }),
    sendText,
  )

  assert.deepEqual(calls, ['oc_one:/repo:codex:定时开发任务'])
  assert.deepEqual(waitCalls, ['task-scheduled:oc_one'])
  assert.equal(sent.length, 1)
  assert.equal(sent[0]?.[0], 'oc_one')
  assert.match(sent[0]?.[1] ?? '', /定时计划 schedule-one 已触发 Worker 任务 task-scheduled/)
  assert.deepEqual(result, {
    status: 'completed',
    result: 'Worker 完成结果',
    alreadySent: true,
  })
})

test('scheduled group Codex tasks are blocked before starting a Worker or sending project details', async () => {
  const startCalls: WorkerRequest[] = []
  const waitCalls: Array<[string, string | undefined, string | undefined]> = []
  const workers: WorkerManager = {
    async start(request) {
      startCalls.push(request)
      throw new Error('group project Worker must not start')
    },
    async list() {
      return []
    },
    async get() {
      return undefined
    },
    async stop() {
      return undefined
    },
    async waitForCompletion(id, chatId, threadId) {
      waitCalls.push([id, chatId, threadId])
      return undefined
    },
  }
  const executor = createScheduleExecutor({ ...baseDeps(), workers })
  const sent: Array<{ chatId: string; text: string; target: unknown }> = []
  const sendText: ScheduleSendText = async (chatId, text, target) => {
    sent.push({ chatId, text, target })
  }

  const result = await executor(
    schedule({
      backend: 'codex',
      projectPath: '/repo',
      instruction: '定时开发任务',
      chatType: 'group',
      threadId: 'omt_schedule',
      sourceMessageId: 'om_schedule_command',
    }),
    sendText,
  )

  assert.deepEqual(startCalls, [])
  assert.deepEqual(waitCalls, [])
  assert.deepEqual(sent, [])
  assert.deepEqual(result, {
    status: 'failed',
    error: '项目操作请在私聊中使用',
    alreadySent: true,
  })
})

test('schedule executor reports missing projects and failed or stopped worker tasks without throwing', async () => {
  const workers: WorkerManager = {
    async start() {
      throw new Error('should not start')
    },
    async list() {
      return []
    },
    async get() {
      return undefined
    },
    async stop() {
      return undefined
    },
  }
  const executor = createScheduleExecutor({ ...baseDeps(), workers })
  const sendText: SendText = async () => {}

  const missing = await executor(schedule({ backend: 'codex' }), sendText)
  assert.equal(missing.status, 'failed')
  assert.equal(missing.alreadySent, false)
  assert.match(missing.error ?? '', /项目路径/)

  const failedWorker: WorkerManager = {
    ...workers,
    async start() {
      return {
        id: 'task-failed',
        chatId: 'oc_one',
        projectPath: '/repo',
        worktreePath: '/worktrees/task-failed',
        instruction: '失败任务',
        backend: 'codex',
        status: 'running',
        createdAt: '2026-12-30T01:00:00.000Z',
      }
    },
    async waitForCompletion() {
      return {
        id: 'task-failed',
        chatId: 'oc_one',
        projectPath: '/repo',
        worktreePath: '/worktrees/task-failed',
        instruction: '失败任务',
        backend: 'codex',
        status: 'failed',
        error: 'Worker 失败。',
        createdAt: '2026-12-30T01:00:00.000Z',
      }
    },
  }
  const failedExecutor = createScheduleExecutor({ ...baseDeps(), workers: failedWorker })
  const failed = await failedExecutor(
    schedule({ backend: 'codex', projectPath: '/repo', instruction: '失败任务' }),
    sendText,
  )
  assert.equal(failed.status, 'failed')
  assert.equal(failed.error, 'Worker 失败。')
  assert.equal(failed.alreadySent, true)
})

test('schedule executor reports a lost worker state and a still-running worker outcome', async () => {
  const runningTask: WorkerTask = {
    id: 'task-running',
    chatId: 'oc_one',
    projectPath: '/repo',
    worktreePath: '/worktrees/task-running',
    instruction: '仍在运行的任务',
    backend: 'codex',
    status: 'running',
    createdAt: '2026-12-30T01:00:00.000Z',
  }
  const makeWorkers = (final: WorkerTask | undefined): WorkerManager => ({
    async start() {
      return runningTask
    },
    async list() {
      return []
    },
    async get() {
      return final
    },
    async stop() {
      return undefined
    },
    async waitForCompletion() {
      return final
    },
  })
  const sendText: SendText = async () => {}
  const lostExecutor = createScheduleExecutor({
    ...baseDeps(),
    workers: makeWorkers(undefined),
  })
  const lost = await lostExecutor(
    schedule({ backend: 'codex', projectPath: '/repo' }),
    sendText,
  )
  assert.deepEqual(lost, {
    status: 'failed',
    error: 'Worker 任务状态丢失。',
    alreadySent: true,
  })

  const runningExecutor = createScheduleExecutor({
    ...baseDeps(),
    workers: makeWorkers(runningTask),
  })
  const running = await runningExecutor(
    schedule({ backend: 'codex', projectPath: '/repo' }),
    sendText,
  )
  assert.deepEqual(running, {
    status: 'completed',
    result: 'Worker 任务 task-running 仍在运行（running）。',
    alreadySent: true,
  })
})
