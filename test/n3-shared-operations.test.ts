import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

import type { Incoming, SendText } from '../src/channels/feishu.js'
import { MemoryStore } from '../src/memory/store.js'
import { createDshHandler } from '../src/runtime/bot.js'
import { ConversationQueue } from '../src/runtime/conversation-queue.js'
import { ConversationContextStore } from '../src/runtime/conversation-context.js'
import { BusinessOperations } from '../src/runtime/operations.js'
import { Scheduler } from '../src/schedules/scheduler.js'
import { ScheduleStore } from '../src/schedules/store.js'
import { ActionGuard } from '../src/tools/action-guard.js'
import { ToolActionLedger } from '../src/tools/action-ledger.js'
import { WorkerDispatcher } from '../src/workers/dispatcher.js'
import { TaskStore } from '../src/workers/store.js'
import type {
  TaskNotifier,
  WorkerBackend,
  WorkerSpec,
  WorkerTask,
} from '../src/workers/types.js'

const execFileAsync = promisify(execFile)

async function withTemp(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mylulu-n3-'))
  try {
    await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function initRepo(directory: string): Promise<string> {
  await mkdir(directory, { recursive: true })
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'MyLuLu Test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'MyLuLu Test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
    GIT_TERMINAL_PROMPT: '0',
  }
  await writeFile(path.join(directory, 'README.md'), 'base\n', 'utf8')
  await execFileAsync('git', ['init', '-q', directory], { env })
  await execFileAsync('git', ['-C', directory, 'add', 'README.md'], { env })
  await execFileAsync('git', ['-C', directory, 'commit', '-q', '-m', 'base'], { env })
  const { stdout } = await execFileAsync('git', ['-C', directory, 'rev-parse', 'HEAD'], { env })
  return stdout.trim()
}

function incoming(text: string, messageId = 'om_private_event'): Incoming {
  return { chatId: 'oc_private', messageId, text }
}

function makeHandler(options: {
  directory: string
  workers?: WorkerDispatcher
  scheduler: Scheduler
  ledgerName: string
}) {
  const memory = new MemoryStore(options.directory)
  const context = new ConversationContextStore(path.join(options.directory, 'contexts.json'))
  const ledger = new ToolActionLedger(path.join(options.directory, options.ledgerName))
  const guard = new ActionGuard(ledger)
  const operations = new BusinessOperations({
    workers: options.workers,
    schedules: options.scheduler,
    context,
    ledger,
    actionGuard: guard,
    logger: { warn: () => {}, error: () => {} },
  })
  const replies: string[] = []
  const sendText: SendText = async (_chatId, text) => {
    replies.push(text)
  }
  const handler = createDshHandler({
    ask: async () => ({ text: 'DSH', sessionId: 'session-n3' }),
    sessions: {
      async get() {
        return undefined
      },
      async set() {},
      async clear() {},
    },
    memory,
    ...(options.workers ? { workers: options.workers } : {}),
    schedules: options.scheduler,
    scheduleTimezone: 'Asia/Shanghai',
    operations,
    actionLedger: ledger,
    actionGuard: guard,
    conversationContext: context,
    conversationQueue: new ConversationQueue(),
  })
  return { handler, replies, sendText, operations, context, ledger }
}

test('N3 private /task replay after rebuild creates one task and one set of notifications', { timeout: 20_000 }, async () => {
  await withTemp(async (directory) => {
    const repo = path.join(directory, 'repo')
    const baseCommit = await initRepo(repo)
    const worktreeRoot = path.join(directory, 'worktrees')
    const taskFile = path.join(directory, 'tasks.json')
    const started: string[] = []
    const finals: string[] = []
    const notifier: TaskNotifier = {
      async notifyStarted(task) {
        started.push(task.id)
        return undefined
      },
      async notifyProgress() {},
      async notifyFinal(task) {
        finals.push(task.id)
      },
    }
    const backend: WorkerBackend = {
      name: 'codex',
      async start(_spec: WorkerSpec) {
        return {
          stop() {},
          async wait() {
            return { result: 'N3_TASK_OK' }
          },
        }
      },
    }
    const makeDispatcher = async () => {
      const dispatcher = new WorkerDispatcher({
        taskStore: new TaskStore(taskFile),
        worktreeRoot,
        backends: [backend],
        notifier,
        progressDelayMs: 0,
      })
      await dispatcher.initialize()
      return dispatcher
    }

    let dispatcher = await makeDispatcher()
    const first = makeHandler({ directory, workers: dispatcher, scheduler: new Scheduler({
      store: new ScheduleStore(path.join(directory, 'schedules.json')),
      executor: async () => ({ status: 'completed', result: 'ok', alreadySent: false }),
      defaultTimezone: 'Asia/Shanghai',
    }), ledgerName: 'ledger-1.json' })
    try {
      await first.handler(incoming(`/task ${repo} :: 补测试`, 'om_private_task'), first.sendText)
      const [task] = await dispatcher.list('oc_private')
      assert.ok(task)
      const done = await dispatcher.waitForCompletion(task.id)
      assert.equal(done?.status, 'completed')
      assert.equal(done?.baseCommit, baseCommit)
      assert.equal(started.length, 1)
      assert.equal(finals.length, 1)
      assert.equal(task.sourceMessageId, 'om_private_task')
    } finally {
      await dispatcher.shutdown()
    }

    dispatcher = await makeDispatcher()
    const second = makeHandler({ directory, workers: dispatcher, scheduler: new Scheduler({
      store: new ScheduleStore(path.join(directory, 'schedules.json')),
      executor: async () => ({ status: 'completed', result: 'ok', alreadySent: false }),
      defaultTimezone: 'Asia/Shanghai',
    }), ledgerName: 'ledger-2.json' })
    try {
      await second.handler(incoming(`/task ${repo} :: 补测试`, 'om_private_task'), second.sendText)
      assert.equal((await new TaskStore(taskFile).list()).length, 1)
      assert.equal(started.length, 1)
      assert.equal(finals.length, 1)
      assert.equal((await readdir(worktreeRoot)).length, 1)
      assert.match(second.replies.at(-1) ?? '', /task-|已存在|已启动/)

      await second.handler(incoming(`/task ${repo} :: 补测试`, 'om_private_task_2'), second.sendText)
      assert.equal((await new TaskStore(taskFile).list()).length, 2)
      assert.equal(started.length, 2)
      const secondTask = (await new TaskStore(taskFile).list())[0]
      assert.ok(secondTask)
      await dispatcher.shutdown()
    } finally {
      await dispatcher.shutdown()
    }
  })
})

test('N3 private /schedule replay after rebuild creates one plan and distinct messages create separate plans', async () => {
  await withTemp(async (directory) => {
    const planFile = path.join(directory, 'schedules.json')
    const makeScheduler = () => new Scheduler({
      store: new ScheduleStore(planFile),
      executor: async () => ({ status: 'completed', result: 'ok', alreadySent: false }),
      defaultTimezone: 'Asia/Shanghai',
      now: () => new Date('2026-12-29T00:00:00.000Z'),
    })
    let scheduler = makeScheduler()
    const first = makeHandler({ directory, scheduler, ledgerName: 'ledger-1.json' })
    await first.handler(
      incoming('/schedule daily 09:00 :: 检查测试', 'om_private_schedule'),
      first.sendText,
    )
    const plans = await scheduler.list('oc_private')
    assert.equal(plans.length, 1)
    assert.equal(plans[0]?.sourceMessageId, 'om_private_schedule')
    assert.match(first.replies.at(-1) ?? '', /定时计划已创建/)

    scheduler = makeScheduler()
    const second = makeHandler({ directory, scheduler, ledgerName: 'ledger-2.json' })
    await second.handler(
      incoming('/schedule daily 09:00 :: 检查测试', 'om_private_schedule'),
      second.sendText,
    )
    assert.equal((await scheduler.list('oc_private')).length, 1)

    await second.handler(
      incoming('/schedule daily 09:00 :: 检查测试', 'om_private_schedule_2'),
      second.sendText,
    )
    assert.equal((await scheduler.list('oc_private')).length, 2)
    await scheduler.stop()
  })
})
