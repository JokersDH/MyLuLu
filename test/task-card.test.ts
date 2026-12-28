import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

import { FeishuTaskNotifier } from '../src/runtime/task-notifier.js'
import {
  TaskCardActions,
  buildTaskCard,
  parseTaskCardAction,
  type TaskCard,
  type TaskTransport,
} from '../src/runtime/task-card.js'
import { WorkerDispatcher } from '../src/workers/dispatcher.js'
import { TaskStore } from '../src/workers/store.js'
import type {
  WorkerBackend,
  WorkerHandle,
  WorkerManager,
  WorkerRequest,
  WorkerResult,
  WorkerSpec,
  WorkerTask,
} from '../src/workers/types.js'

const execFileAsync = promisify(execFile)

function task(overrides: Partial<WorkerTask> = {}): WorkerTask {
  return {
    id: 'task-card-1',
    chatId: 'oc_chat',
    projectPath: '/repo',
    worktreePath: '/worktrees/task-card-1',
    instruction: '检查任务',
    backend: 'codex',
    status: 'running',
    createdAt: '2026-12-30T01:00:00.000Z',
    startedAt: '2026-12-30T01:00:01.000Z',
    ...overrides,
  }
}

function callback(value: Record<string, unknown>, chatId = 'oc_chat'): unknown {
  return {
    context: { open_chat_id: chatId, open_message_id: 'om_card' },
    action: { tag: 'button', value },
  }
}

test('builds one task card with required fields and only offers stop while active', () => {
  const running = buildTaskCard(task())
  const runningJson = JSON.stringify(running)
  assert.match(runningJson, /MyLuLu Worker · task-card-1/)
  assert.match(runningJson, /task-card-1/)
  assert.match(runningJson, /codex/)
  assert.match(runningJson, /运行中（running）/)
  assert.ok(runningJson.includes('/repo'))
  assert.ok(runningJson.includes('/worktrees/task-card-1'))
  assert.match(runningJson, /查看结果/)
  assert.match(runningJson, /停止任务/)
  assert.equal((running.config as Record<string, unknown>).update_multi, true)

  const completed = buildTaskCard(
    task({ status: 'completed', result: '完成结果摘要' }),
  )
  const completedJson = JSON.stringify(completed)
  assert.match(completedJson, /已完成（completed）/)
  assert.match(completedJson, /完成结果摘要/)
  assert.match(completedJson, /查看结果/)
  assert.doesNotMatch(completedJson, /停止任务/)
})

test('parses only card actions bound to the original chat and task', () => {
  assert.deepEqual(
    parseTaskCardAction(
      callback({ op: 'stop', taskId: 'task-card-1', chatId: 'oc_chat' }),
    ),
    { op: 'stop', taskId: 'task-card-1', chatId: 'oc_chat' },
  )
  assert.equal(
    parseTaskCardAction(
      callback({ op: 'stop', taskId: 'task-card-1', chatId: 'oc_chat' }, 'oc_other'),
    ),
    undefined,
  )
  assert.equal(parseTaskCardAction({ action: { value: { op: 'stop' } } }), undefined)
  assert.equal(
    parseTaskCardAction(
      callback({ op: 'start', taskId: 'task-card-1', chatId: 'oc_chat' }),
    ),
    undefined,
  )
  const topLevel = parseTaskCardAction({
    open_chat_id: 'oc_chat',
    action: { value: { op: 'result', taskId: 'task-card-1', chatId: 'oc_chat' } },
  })
  assert.equal(topLevel?.op, 'result')
})

test('card stop is idempotent, view-result sends text to the original chat, and errors are safe', async () => {
  const stoppedTask = task({ status: 'stopped', finishedAt: '2026-12-30T01:02:00.000Z' })
  const stopCalls: string[] = []
  const workers: WorkerManager = {
    async start() {
      throw new Error('not used')
    },
    async list() {
      return []
    },
    async get(id, chatId) {
      return id === 'task-card-1' && chatId === 'oc_chat' ? task() : undefined
    },
    async stop(id, chatId) {
      stopCalls.push(`${id}:${chatId}`)
      return id === 'task-card-1' && chatId === 'oc_chat' ? { ...stoppedTask } : undefined
    },
  }
  const sent: Array<[string, string]> = []
  const transport: TaskTransport = {
    sendText: async (chatId, text) => {
      sent.push([chatId, text])
    },
    updateCard: async () => {},
  }
  const actions = new TaskCardActions(workers, transport)
  const stopValue = { op: 'stop', taskId: 'task-card-1', chatId: 'oc_chat' }

  const first = await actions.handle(callback(stopValue))
  assert.equal(first.toast?.type, 'success')
  assert.match(first.toast?.content ?? '', /已请求停止任务/)
  const rawCard = JSON.stringify(first.card?.data ?? {})
  assert.match(rawCard, /已停止（stopped）/)
  assert.doesNotMatch(rawCard, /停止任务/)

  const second = await actions.handle(callback(stopValue))
  assert.equal(second.toast?.type, 'success')
  assert.deepEqual(stopCalls, [
    'task-card-1:oc_chat',
    'task-card-1:oc_chat',
  ])

  const result = await actions.handle(
    callback({ op: 'result', taskId: 'task-card-1', chatId: 'oc_chat' }),
  )
  assert.equal(result.toast?.type, 'info')
  assert.equal(sent[0]?.[0], 'oc_chat')
  assert.match(sent[0]?.[1] ?? '', /当前任务仍在运行|任务 task-card-1/)
  assert.equal(
    (await actions.handle(callback(stopValue, 'oc_other'))).toast?.type,
    'error',
  )

  const brokenWorkers: WorkerManager = {
    ...workers,
    async stop() {
      throw new Error('private-stop-token')
    },
  }
  const logs: string[] = []
  const broken = new TaskCardActions(
    brokenWorkers,
    transport,
    {
      info: (line) => logs.push(line),
      warn: (line) => logs.push(line),
      error: (line) => logs.push(line),
    },
  )
  const failed = await broken.handle(callback(stopValue))
  assert.equal(failed.toast?.type, 'error')
  assert.match(failed.toast?.content ?? '', /任务操作失败/)
  assert.doesNotMatch(failed.toast?.content ?? '', /private-stop-token/)
  assert.doesNotMatch(logs.join('\n'), /private-stop-token/)
})

test('notifier starts with a card, updates the same message id, and falls back to text on card failure', async () => {
  const sendCardCalls: Array<{ chatId: string; card: TaskCard }> = []
  const updateCalls: Array<{ messageId: string; card: TaskCard }> = []
  const textCalls: Array<[string, string]> = []
  const transport: TaskTransport = {
    sendText: async (chatId, text) => {
      textCalls.push([chatId, text])
    },
    sendCard: async (chatId, card) => {
      sendCardCalls.push({ chatId, card })
      return 'om_task_card'
    },
    updateCard: async (messageId, card) => {
      updateCalls.push({ messageId, card })
    },
  }
  const notifier = new FeishuTaskNotifier(transport)
  const running = task()
  const messageId = await notifier.notifyStarted(running)
  assert.equal(messageId, 'om_task_card')
  assert.equal(sendCardCalls.length, 1)
  assert.equal(textCalls.length, 0)

  const withCard = task({ cardMessageId: messageId })
  await notifier.notifyProgress(withCard)
  await notifier.notifyFinal(task({ ...withCard, status: 'completed', result: '卡片结果' }))
  assert.deepEqual(updateCalls.map((call) => call.messageId), [
    'om_task_card',
    'om_task_card',
  ])
  assert.match(JSON.stringify(updateCalls[1]?.card), /卡片结果/)
  assert.equal(textCalls.length, 0)

  const failingTransport: TaskTransport = {
    sendText: async (chatId, text) => {
      textCalls.push([chatId, text])
    },
    sendCard: async () => {
      throw new Error('card send failed')
    },
    updateCard: async () => {
      throw new Error('card update failed')
    },
  }
  const fallback = new FeishuTaskNotifier(failingTransport)
  assert.equal(await fallback.notifyStarted(running), undefined)
  assert.match(textCalls.at(-1)?.[1] ?? '', /任务已启动/)
  await fallback.notifyFinal(task({ cardMessageId: 'om_task_card', status: 'failed', error: '失败' }))
  assert.match(textCalls.at(-1)?.[1] ?? '', /失败/)
  assert.equal(textCalls.at(-1)?.[0], 'oc_chat')
})

class GatedBackend implements WorkerBackend {
  readonly name = 'codex' as const
  private release!: () => void
  private readonly gate = new Promise<void>((resolve) => {
    this.release = resolve
  })

  async start(_spec: WorkerSpec): Promise<WorkerHandle> {
    return {
      async stop() {
        // The test resolves the gate explicitly.
      },
      wait: async (): Promise<WorkerResult> => {
        await this.gate
        return { result: '卡片任务完成' }
      },
    }
  }

  finish(): void {
    this.release()
  }
}

test('dispatcher saves the start card id and updates that same card on completion', { timeout: 10_000 }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mylulu-card-dispatch-'))
  const repo = path.join(directory, 'repo')
  try {
    await mkdir(repo)
    await execFileAsync('git', ['-C', repo, 'init'])
    await execFileAsync('git', ['-C', repo, 'config', 'user.email', 'card-test@example.invalid'])
    await execFileAsync('git', ['-C', repo, 'config', 'user.name', 'Card Test'])
    await execFileAsync('git', ['-C', repo, 'config', 'commit.gpgsign', 'false'])
    await writeFile(path.join(repo, 'README.md'), 'base\n', 'utf8')
    await execFileAsync('git', ['-C', repo, 'add', 'README.md'])
    await execFileAsync('git', ['-C', repo, 'commit', '-m', 'initial'])

    const backend = new GatedBackend()
    const storeFile = path.join(directory, 'tasks.json')
    const dispatcher = new WorkerDispatcher({
      taskStore: new TaskStore(storeFile),
      worktreeRoot: path.join(directory, 'worktrees'),
      backends: [backend],
      progressDelayMs: 0,
    })
    const updates: Array<{ messageId: string; card: TaskCard }> = []
    const transport: TaskTransport = {
      sendText: async () => {},
      sendCard: async () => 'om_start_card',
      updateCard: async (messageId, card) => {
        updates.push({ messageId, card })
      },
    }
    try {
      await dispatcher.initialize()
      dispatcher.setNotifier(new FeishuTaskNotifier(transport))
      assert.equal(dispatcher.startNotificationManaged, true)
      const started = await dispatcher.start({
        chatId: 'oc_chat',
        projectPath: repo,
        instruction: '卡片任务',
      })
      assert.equal(started.cardMessageId, 'om_start_card')
      assert.equal(started.status, 'running')

      backend.finish()
      const completed = await dispatcher.waitForCompletion(started.id, 'oc_chat')
      assert.equal(completed?.status, 'completed')
      assert.equal(completed?.result, '卡片任务完成')
      assert.equal(updates.length, 1)
      assert.equal(updates[0]?.messageId, 'om_start_card')
      assert.match(JSON.stringify(updates[0]?.card), /卡片任务完成/)

      const reloaded = new TaskStore(storeFile)
      await reloaded.initialize()
      assert.equal((await reloaded.get(started.id))?.cardMessageId, 'om_start_card')
    } finally {
      await dispatcher.shutdown()
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
