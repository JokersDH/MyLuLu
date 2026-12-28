import assert from 'node:assert/strict'
import test from 'node:test'

import type { Incoming, SendText } from '../src/channels/feishu.js'
import { createDshHandler } from '../src/runtime/bot.js'
import {
  WorkerError,
  type WorkerManager,
  type WorkerRequest,
} from '../src/workers/codex.js'
import type { WorkerTask } from '../src/workers/store.js'

function incoming(chatId: string, text: string): Incoming {
  return { chatId, messageId: `om_${Math.random()}`, text }
}

function task(overrides: Partial<WorkerTask> = {}): WorkerTask {
  return {
    id: 'task-one',
    chatId: 'oc_one',
    projectPath: '/repo',
    worktreePath: '/worktrees/task-one',
    instruction: '修复一个小问题',
    backend: 'codex',
    status: 'running',
    createdAt: '2026-12-27T08:00:00.000Z',
    ...overrides,
  }
}

class StubWorkers implements WorkerManager {
  readonly tasks = new Map<string, WorkerTask>()
  readonly startCalls: WorkerRequest[] = []
  readonly stopCalls: Array<{ id: string; chatId: string | undefined }> = []
  startError: unknown
  private nextId = 0

  async start(request: WorkerRequest): Promise<WorkerTask> {
    this.startCalls.push(request)
    if (this.startError) throw this.startError
    this.nextId += 1
    const created = task({
      id: `task-${this.nextId}`,
      chatId: request.chatId,
      projectPath: request.projectPath,
      worktreePath: `/worktrees/task-${this.nextId}`,
      instruction: request.instruction,
      backend: request.backend ?? 'codex',
      status: 'running',
    })
    this.tasks.set(created.id, created)
    return { ...created }
  }

  async list(chatId?: string): Promise<WorkerTask[]> {
    return [...this.tasks.values()]
      .filter((item) => chatId === undefined || item.chatId === chatId)
      .map((item) => ({ ...item }))
  }

  async get(id: string, chatId?: string): Promise<WorkerTask | undefined> {
    const found = this.tasks.get(id)
    if (!found || (chatId !== undefined && found.chatId !== chatId)) return undefined
    return { ...found }
  }

  async stop(id: string, chatId?: string): Promise<WorkerTask | undefined> {
    this.stopCalls.push({ id, chatId })
    const found = this.tasks.get(id)
    if (!found || (chatId !== undefined && found.chatId !== chatId)) return undefined
    if (found.status === 'starting' || found.status === 'running') {
      found.status = 'stopped'
      found.finishedAt = '2026-12-27T08:02:00.000Z'
    }
    return { ...found }
  }
}

function createTestHandler(workers?: WorkerManager) {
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
    ...(workers ? { workers } : {}),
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
    askCalls: () => askCalls,
    sessionCalls: () => sessionCalls,
    sendText,
  }
}

test('/task parses the project and description, starts a worker, and never calls DSH', async () => {
  const workers = new StubWorkers()
  const testHandler = createTestHandler(workers)

  await testHandler.handler(
    incoming('oc_one', '/task /repo :: 修复登录 :: 并补测试'),
    testHandler.sendText,
  )

  assert.equal(workers.startCalls.length, 1)
  assert.equal(workers.startCalls[0]?.chatId, 'oc_one')
  assert.equal(workers.startCalls[0]?.projectPath, '/repo')
  assert.equal(workers.startCalls[0]?.instruction, '修复登录 :: 并补测试')
  assert.match(workers.startCalls[0]?.sourceMessageId ?? '', /^om_/)
  assert.equal(testHandler.sent.length, 1)
  assert.match(testHandler.sent[0] ?? '', /任务已启动：task-1/)
  assert.match(testHandler.sent[0] ?? '', /工作区：\/worktrees\/task-1/)
  assert.match(testHandler.sent[0] ?? '', /\/status task-1/)
  assert.equal(testHandler.askCalls(), 0)
  assert.equal(testHandler.sessionCalls(), 0)
})

test('/task selects codex or dsh explicitly and rejects an unknown backend', async () => {
  const workers = new StubWorkers()
  const testHandler = createTestHandler(workers)

  await testHandler.handler(
    incoming('oc_one', '/task --backend=dsh /repo :: 用 DSH 执行'),
    testHandler.sendText,
  )
  assert.equal(workers.startCalls.at(-1)?.chatId, 'oc_one')
  assert.equal(workers.startCalls.at(-1)?.projectPath, '/repo')
  assert.equal(workers.startCalls.at(-1)?.instruction, '用 DSH 执行')
  assert.equal(workers.startCalls.at(-1)?.backend, 'dsh')
  assert.match(workers.startCalls.at(-1)?.sourceMessageId ?? '', /^om_/)
  assert.match(testHandler.sent.at(-1) ?? '', /任务已启动：task-1（dsh）/)

  await testHandler.handler(
    incoming('oc_one', '/task --backend=codex /repo :: 用 Codex 执行'),
    testHandler.sendText,
  )
  assert.equal(workers.startCalls.at(-1)?.backend, 'codex')

  const before = workers.startCalls.length
  await testHandler.handler(
    incoming('oc_one', '/task --backend=unknown /repo :: 不应启动'),
    testHandler.sendText,
  )
  assert.equal(workers.startCalls.length, before)
  assert.equal(testHandler.sent.at(-1), '不支持的 Worker 后端。可用：codex、dsh。')
  assert.equal(testHandler.askCalls(), 0)
})

test('/task and id commands return usage without starting work when arguments are missing', async () => {
  const workers = new StubWorkers()
  const testHandler = createTestHandler(workers)
  for (const text of ['/task', '/task /repo', '/task /repo ::', '/task :: 描述']) {
    await testHandler.handler(incoming('oc_one', text), testHandler.sendText)
  }
  for (const text of ['/stop', '/result', '/stop   ', '/result   ']) {
    await testHandler.handler(incoming('oc_one', text), testHandler.sendText)
  }

  assert.equal(workers.startCalls.length, 0)
  assert.equal(workers.stopCalls.length, 0)
  assert.equal(testHandler.sent.filter((line) => line === '用法：/task <项目路径> :: <任务描述>').length, 4)
  assert.ok(testHandler.sent.includes('用法：/stop <任务 ID>'))
  assert.ok(testHandler.sent.includes('用法：/result <任务 ID>'))
  assert.equal(testHandler.askCalls(), 0)
  assert.equal(testHandler.sessionCalls(), 0)
})

test('/status lists only the current chat and hides another chat task by ID', async () => {
  const workers = new StubWorkers()
  workers.tasks.set('task-a', task({ id: 'task-a', chatId: 'oc_one' }))
  workers.tasks.set('task-b', task({ id: 'task-b', chatId: 'oc_two', status: 'completed', result: '别人的结果' }))
  workers.tasks.set(
    'task-c',
    task({ id: 'task-c', chatId: 'oc_one', status: 'completed', result: '自己的结果' }),
  )
  const testHandler = createTestHandler(workers)

  await testHandler.handler(incoming('oc_one', '/status'), testHandler.sendText)
  assert.match(testHandler.sent[0] ?? '', /task-a/)
  assert.match(testHandler.sent[0] ?? '', /task-c/)
  assert.doesNotMatch(testHandler.sent[0] ?? '', /task-b|别人的结果/)

  await testHandler.handler(incoming('oc_one', '/status task-b'), testHandler.sendText)
  assert.equal(testHandler.sent.at(-1), '没有找到这个任务。')

  await testHandler.handler(incoming('oc_one', '/status task-a'), testHandler.sendText)
  assert.match(testHandler.sent.at(-1) ?? '', /任务 task-a/)
  assert.match(testHandler.sent.at(-1) ?? '', /运行中（running）/)
  assert.match(testHandler.sent.at(-1) ?? '', /后端：codex/)
  assert.match(testHandler.sent.at(-1) ?? '', /任务描述：\n修复一个小问题/)
  assert.doesNotMatch(testHandler.sent.at(-1) ?? '', /自己的结果/)

  await testHandler.handler(incoming('oc_empty', '/status'), testHandler.sendText)
  assert.equal(testHandler.sent.at(-1), '当前没有任务。')
  assert.equal(testHandler.askCalls(), 0)
})

test('/stop scopes by chat, handles finished tasks, and /result formats each state', async () => {
  const workers = new StubWorkers()
  workers.tasks.set('task-run', task({ id: 'task-run', chatId: 'oc_one' }))
  workers.tasks.set(
    'task-done',
    task({
      id: 'task-done',
      chatId: 'oc_one',
      status: 'completed',
      result: '已完成的结果',
    }),
  )
  workers.tasks.set(
    'task-fail',
    task({
      id: 'task-fail',
      chatId: 'oc_one',
      status: 'failed',
      error: 'Codex 任务失败（退出码 7）。',
    }),
  )
  workers.tasks.set('task-other', task({ id: 'task-other', chatId: 'oc_two' }))
  const testHandler = createTestHandler(workers)

  await testHandler.handler(incoming('oc_one', '/stop task-other'), testHandler.sendText)
  assert.equal(testHandler.sent.at(-1), '没有找到这个任务。')
  assert.equal(workers.tasks.get('task-other')?.status, 'running')

  await testHandler.handler(incoming('oc_one', '/stop task-run'), testHandler.sendText)
  assert.deepEqual(workers.stopCalls.at(-1), { id: 'task-run', chatId: 'oc_one' })
  assert.match(testHandler.sent.at(-1) ?? '', /已请求停止任务 task-run/)
  assert.equal(workers.tasks.get('task-run')?.status, 'stopped')

  await testHandler.handler(incoming('oc_one', '/stop task-done'), testHandler.sendText)
  assert.match(testHandler.sent.at(-1) ?? '', /已结束（已完成（completed）），无需停止/)

  await testHandler.handler(incoming('oc_one', '/result task-done'), testHandler.sendText)
  assert.match(testHandler.sent.at(-1) ?? '', /任务 task-done 已完成/)
  assert.match(testHandler.sent.at(-1) ?? '', /已完成的结果/)
  assert.match(testHandler.sent.at(-1) ?? '', /尚未合并到原项目/)

  await testHandler.handler(incoming('oc_one', '/result task-fail'), testHandler.sendText)
  assert.match(testHandler.sent.at(-1) ?? '', /任务 task-fail 失败/)
  assert.match(testHandler.sent.at(-1) ?? '', /退出码 7/)

  await testHandler.handler(incoming('oc_one', '/result task-run'), testHandler.sendText)
  assert.match(testHandler.sent.at(-1) ?? '', /已停止/)
  assert.match(testHandler.sent.at(-1) ?? '', /工作区：\/worktrees\/task-one/)

  await testHandler.handler(incoming('oc_one', '/result task-other'), testHandler.sendText)
  assert.equal(testHandler.sent.at(-1), '没有找到这个任务。')
  assert.equal(testHandler.askCalls(), 0)
  assert.equal(testHandler.sessionCalls(), 0)
})

test('worker errors are safe: validation details are shown but unexpected errors are not echoed', async () => {
  const workers = new StubWorkers()
  const testHandler = createTestHandler(workers)

  workers.startError = new WorkerError('project', '无法访问项目路径，或该项目不是 Git 仓库。')
  await testHandler.handler(
    incoming('oc_one', '/task /missing :: sensitive instruction'),
    testHandler.sendText,
  )
  assert.equal(testHandler.sent.at(-1), '无法访问项目路径，或该项目不是 Git 仓库。')
  assert.ok(testHandler.logs.at(-1)?.includes('WorkerError:project'))
  assert.doesNotMatch(testHandler.logs.join('\n'), /sensitive instruction/)

  workers.startError = new Error('private-token-and-command-output')
  await testHandler.handler(
    incoming('oc_one', '/task /repo :: another sensitive instruction'),
    testHandler.sendText,
  )
  assert.equal(testHandler.sent.at(-1), 'Worker 操作失败，请稍后重试。')
  assert.doesNotMatch(testHandler.sent.join('\n'), /private-token|sensitive instruction/)
  assert.doesNotMatch(testHandler.logs.join('\n'), /private-token|sensitive instruction/)
  assert.equal(testHandler.askCalls(), 0)
})

test('worker commands report disabled workers without falling back to DSH', async () => {
  const testHandler = createTestHandler()
  await testHandler.handler(incoming('oc_one', '/task /repo :: 描述'), testHandler.sendText)
  assert.equal(testHandler.sent.at(-1), 'Worker 未启用。')
  await testHandler.handler(incoming('oc_one', '/status'), testHandler.sendText)
  assert.equal(testHandler.sent.at(-1), 'Worker 未启用。')
  assert.equal(testHandler.askCalls(), 0)
  assert.equal(testHandler.sessionCalls(), 0)
})

test('a message with a longer command prefix is still ordinary DSH chat', async () => {
  const workers = new StubWorkers()
  const testHandler = createTestHandler(workers)
  await testHandler.handler(incoming('oc_one', '/taskforce 是普通文字'), testHandler.sendText)
  assert.equal(workers.startCalls.length, 0)
  assert.equal(testHandler.askCalls(), 1)
  assert.equal(testHandler.sent.at(-1), 'DSH')
})
