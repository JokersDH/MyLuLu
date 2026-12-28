import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

import { MemoryStore } from '../src/memory/store.js'
import { ConversationContextStore } from '../src/runtime/conversation-context.js'
import { Scheduler } from '../src/schedules/scheduler.js'
import { ScheduleStore } from '../src/schedules/store.js'
import type { ScheduleRecord } from '../src/schedules/types.js'
import { ToolActionLedger, type ToolActionResult } from '../src/tools/action-ledger.js'
import { CoordinatorToolRuntime } from '../src/tools/runtime.js'
import { WorkerDispatcher } from '../src/workers/dispatcher.js'
import { TaskStore } from '../src/workers/store.js'
import type {
  WorkerBackend,
  WorkerRequest,
  WorkerTask,
  TaskNotifier,
} from '../src/workers/types.js'

const execFileAsync = promisify(execFile)
const FIXED_NOW = new Date('2026-12-29T00:00:00.000Z')

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

async function withTemp(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mylulu-r2-'))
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
  await execFileAsync('git', ['init', '-q', directory], { env })
  await writeFile(path.join(directory, 'README.md'), 'base\n', 'utf8')
  await execFileAsync('git', ['-C', directory, 'add', 'README.md'], { env })
  await execFileAsync('git', ['-C', directory, 'commit', '-q', '-m', 'base'], { env })
  const { stdout } = await execFileAsync('git', ['-C', directory, 'rev-parse', 'HEAD'], { env })
  return stdout.trim()
}

class StubWorkers {
  readonly starts: WorkerRequest[] = []
  readonly stops: string[] = []
  readonly tasks = new Map<string, WorkerTask>()

  constructor(seed: WorkerTask[] = []) {
    for (const task of seed) this.tasks.set(task.id, { ...task })
  }

  async start(request: WorkerRequest): Promise<WorkerTask> {
    this.starts.push(request)
    const id = `task-${this.starts.length}`
    const task: WorkerTask = {
      id,
      chatId: request.chatId,
      projectPath: request.projectPath,
      worktreePath: `/worktrees/${id}`,
      instruction: request.instruction,
      backend: request.backend ?? 'codex',
      status: 'running',
      createdAt: FIXED_NOW.toISOString(),
      ...(request.sourceMessageId ? { sourceMessageId: request.sourceMessageId } : {}),
    }
    this.tasks.set(id, task)
    return { ...task }
  }

  async list(): Promise<WorkerTask[]> {
    return [...this.tasks.values()]
      .filter((task) => task.chatId === 'oc_private')
      .map((task) => ({ ...task }))
  }

  async get(id: string): Promise<WorkerTask | undefined> {
    const task = this.tasks.get(id)
    return task ? { ...task } : undefined
  }

  async stop(id: string): Promise<WorkerTask | undefined> {
    const task = this.tasks.get(id)
    if (!task) return undefined
    this.stops.push(id)
    task.status = 'stopped'
    task.finishedAt = FIXED_NOW.toISOString()
    return { ...task }
  }
}

async function callTool(
  runtime: CoordinatorToolRuntime,
  turnEnv: { env: NodeJS.ProcessEnv; close(): void },
  tool: string,
  args: Record<string, unknown>,
  callId = 'call_r2',
): Promise<ToolActionResult> {
  const response = await fetch(turnEnv.env.MYLULU_TOOL_URL ?? '', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${turnEnv.env.MYLULU_TOOL_TOKEN}`,
    },
    body: JSON.stringify({ tool, args, callId }),
  })
  return (await response.json()) as ToolActionResult
}

async function setup(
  directory: string,
  workers: StubWorkers,
  ledgerPath = path.join(directory, 'tool-actions.json'),
) {
  const memory = new MemoryStore(directory)
  await memory.initialize()
  const context = new ConversationContextStore(path.join(directory, 'contexts.json'))
  const scheduler = new Scheduler({
    store: new ScheduleStore(path.join(directory, 'schedules.json')),
    executor: async () => ({ status: 'completed', result: 'ok', alreadySent: false }),
    defaultTimezone: 'Asia/Shanghai',
    now: () => FIXED_NOW,
  })
  const runtime = new CoordinatorToolRuntime({
    workers,
    schedules: scheduler,
    memory,
    timezone: 'Asia/Shanghai',
    context,
    ledger: new ToolActionLedger(ledgerPath),
    now: () => FIXED_NOW,
  })
  await runtime.start()
  return { runtime, memory, context, scheduler }
}

test('R2 concurrent worker_start with the same source/callId creates one task, worktree and notification set', { timeout: 15_000 }, async () => {
  await withTemp(async (directory) => {
    const repo = path.join(directory, 'repo')
    const baseCommit = await initRepo(repo)
    const worktreeRoot = path.join(directory, 'worktrees')
    const backendStarts: string[] = []
    let releaseStart!: () => void
    const startGate = new Promise<void>((resolve) => {
      releaseStart = resolve
    })
    let firstStarted!: () => void
    const firstStartedSignal = new Promise<void>((resolve) => {
      firstStarted = resolve
    })
    const startedNotifications: string[] = []
    const finalNotifications: Array<{ id: string; status: string }> = []
    const notifier: TaskNotifier = {
      async notifyStarted(task) {
        startedNotifications.push(task.id)
        return undefined
      },
      async notifyProgress() {},
      async notifyFinal(task) {
        finalNotifications.push({ id: task.id, status: task.status })
      },
    }
    const backend: WorkerBackend = {
      name: 'codex',
      async start(spec) {
        backendStarts.push(spec.taskId)
        return {
          stop() {},
          async wait() {
            return { result: 'R2_OK' }
          },
        }
      },
    }
    const taskFile = path.join(directory, 'tasks.json')
    const dispatcher = new WorkerDispatcher({
      taskStore: new TaskStore(taskFile),
      worktreeRoot,
      backends: [backend],
      notifier,
      progressDelayMs: 0,
    })
    await dispatcher.initialize()
    const originalStart = dispatcher.start.bind(dispatcher)
    let managerStarts = 0
    dispatcher.start = async (request: WorkerRequest) => {
      managerStarts += 1
      if (managerStarts === 1) {
        firstStarted()
        await startGate
      }
      return originalStart(request)
    }
    const { runtime, memory } = await setup(directory, dispatcher as unknown as StubWorkers)
    const turn = runtime.beginTurn(
      { chatId: 'oc_private', chatType: 'p2p', sourceMessageId: 'om_same' },
      '给项目补一个测试',
    )
    try {
      const first = callTool(runtime, turn, 'worker_start', {
        project: repo,
        backend: 'codex',
        instruction: '补一个测试',
      })
      await firstStartedSignal
      const second = callTool(
        runtime,
        turn,
        'worker_start',
        {
          project: repo,
          backend: 'codex',
          instruction: '添加一个测试',
        },
        'call_r2_different',
      )
      await new Promise((resolve) => setTimeout(resolve, 25))
      releaseStart()
      const [left, right] = await Promise.all([first, second])
      assert.equal(left.ok, true)
      assert.equal(right.ok, true)
      assert.equal(left.taskId, right.taskId)
      const taskId = String(left.taskId)
      const finished = await dispatcher.waitForCompletion(taskId)
      assert.equal(finished?.status, 'completed')
      assert.equal(finished?.result, 'R2_OK')
      assert.equal(finished?.baseCommit, baseCommit)
      assert.equal(managerStarts, 1)
      assert.equal(backendStarts.length, 1)
      assert.equal(startedNotifications.length, 1)
      assert.equal(finalNotifications.length, 1)
      assert.equal(finalNotifications[0]?.id, taskId)
      assert.equal(finalNotifications[0]?.status, 'completed')
      const stored = await new TaskStore(taskFile).list()
      assert.equal(stored.length, 1)
      assert.equal(stored[0]?.id, taskId)
      assert.equal(stored[0]?.sourceMessageId, 'om_same')
      const worktrees = await readFile(path.join(worktreeRoot, taskId, 'README.md'), 'utf8')
      assert.equal(worktrees, 'base\n')

      const replay = await callTool(runtime, turn, 'worker_start', {
        project: repo,
        backend: 'codex',
        instruction: '补一个测试',
      }, 'call_r2_retry')
      assert.equal(replay.ok, true)
      assert.equal(replay.taskId, taskId)
      assert.equal(managerStarts, 1)
      assert.equal(startedNotifications.length, 1)
      assert.equal(finalNotifications.length, 1)
      const memoryContext = await memory.loadContext()
      assert.equal(memoryContext.memory.includes('R2_OK'), false)
    } finally {
      turn.close()
      await runtime.close()
      await dispatcher.shutdown()
    }
  })
})

test('R2 business-record replay survives a missing or failing ledger and different sources still start', async () => {
  await withTemp(async (directory) => {
    const workers = new StubWorkers()
    const firstRuntime = await setup(directory, workers, path.join(directory, 'ledger-a.json'))
    const turn = firstRuntime.runtime.beginTurn(
      { chatId: 'oc_private', chatType: 'p2p', sourceMessageId: 'om_source_one' },
      '给项目补一个测试',
    )
    try {
      const first = await callTool(firstRuntime.runtime, turn, 'worker_start', {
        project: '/repo',
        instruction: '补一个测试',
      })
      assert.equal(first.ok, true)
      assert.equal(workers.starts.length, 1)
    } finally {
      turn.close()
      await firstRuntime.runtime.close()
    }

    // Restart with a fresh ledger: business data must still prevent a new task.
    const second = await setup(directory, workers, path.join(directory, 'ledger-b.json'))
    const secondTurn = second.runtime.beginTurn(
      { chatId: 'oc_private', chatType: 'p2p', sourceMessageId: 'om_source_one' },
      '给项目补一个测试',
    )
    try {
      const replay = await callTool(second.runtime, secondTurn, 'worker_start', {
        project: '/repo',
        instruction: '补一个测试',
      })
      assert.equal(replay.ok, true)
      assert.equal(replay.taskId, 'task-1')
      assert.equal(workers.starts.length, 1)

      const conflict = await callTool(second.runtime, secondTurn, 'worker_start', {
        project: '/other-repo',
        instruction: '另一个任务',
      }, 'call_other_target')
      assert.equal(conflict.ok, false)
      assert.equal(workers.starts.length, 1)

      const newSource = second.runtime.beginTurn(
        { chatId: 'oc_private', chatType: 'p2p', sourceMessageId: 'om_source_two' },
        '给项目补一个测试',
      )
      try {
        const distinct = await callTool(second.runtime, newSource, 'worker_start', {
          project: '/repo',
          instruction: '补一个测试',
        })
        assert.equal(distinct.ok, true)
        assert.notEqual(distinct.taskId, 'task-1')
        assert.equal(workers.starts.length, 2)
      } finally {
        newSource.close()
      }

      // Failing ledger writes must not cause a duplicate on replay.
      const failingLedger = {
        async get() {
          return undefined
        },
        async getEntry() {
          return undefined
        },
        async set() {
          throw new Error('simulated ledger failure')
        },
      }
      const failingRuntime = new CoordinatorToolRuntime({
        workers,
        schedules: second.scheduler,
        memory: second.memory,
        timezone: 'Asia/Shanghai',
        context: second.context,
        ledger: failingLedger as unknown as ToolActionLedger,
        now: () => FIXED_NOW,
      })
      await failingRuntime.start()
      const failingTurn = failingRuntime.beginTurn(
        { chatId: 'oc_private', chatType: 'p2p', sourceMessageId: 'om_source_three' },
        '给项目补一个测试',
      )
      try {
        const firstWrite = await callTool(failingRuntime, failingTurn, 'worker_start', {
          project: '/repo',
          instruction: '补一个测试',
        })
        assert.equal(firstWrite.ok, true)
        assert.equal(workers.starts.length, 3)
        const retry = await callTool(failingRuntime, failingTurn, 'worker_start', {
          project: '/repo',
          instruction: '补一个测试',
        }, 'call_retry_after_write_failure')
        assert.equal(retry.ok, true)
        assert.equal(workers.starts.length, 3)
      } finally {
        failingTurn.close()
        await failingRuntime.close()
      }
    } finally {
      secondTurn.close()
      await second.runtime.close()
    }
  })
})

test('R2 duplicate schedule, memory and stop calls do not repeat side effects and distinct sources remain separate', async () => {
  await withTemp(async (directory) => {
    const workers = new StubWorkers([
      {
        id: 'task-a',
        chatId: 'oc_private',
        projectPath: '/repo',
        worktreePath: '/worktrees/task-a',
        instruction: '旧任务 A',
        backend: 'codex',
        status: 'running',
        createdAt: FIXED_NOW.toISOString(),
      },
      {
        id: 'task-b',
        chatId: 'oc_private',
        projectPath: '/repo',
        worktreePath: '/worktrees/task-b',
        instruction: '旧任务 B',
        backend: 'codex',
        status: 'running',
        createdAt: FIXED_NOW.toISOString(),
      },
    ])
    const { runtime, memory, scheduler } = await setup(directory, workers)
    try {
      const scheduleTurn = runtime.beginTurn(
        { chatId: 'oc_private', chatType: 'p2p', sourceMessageId: 'om_schedule' },
        '每天九点提醒我检查测试',
      )
      try {
        const [left, right] = await Promise.all([
          callTool(runtime, scheduleTurn, 'schedule_create', {
            kind: 'daily',
            localTime: '09:00',
            instruction: '检查测试',
          }),
          callTool(runtime, scheduleTurn, 'schedule_create', {
            kind: 'daily',
            localTime: '09:00',
            instruction: '检查测试',
          }),
        ])
        assert.equal(left.ok, true)
        assert.equal(right.ok, true)
        assert.equal(left.id, right.id)
        const plans = await scheduler.list()
        assert.equal(plans.length, 1)
        const replay = await callTool(runtime, scheduleTurn, 'schedule_create', {
          kind: 'daily',
          localTime: '09:00',
          instruction: '检查测试',
        })
        assert.equal(replay.id, left.id)
        assert.equal((await scheduler.list()).length, 1)
      } finally {
        scheduleTurn.close()
      }
      const otherScheduleTurn = runtime.beginTurn(
        { chatId: 'oc_private', chatType: 'p2p', sourceMessageId: 'om_schedule_two' },
        '每天九点提醒我检查测试',
      )
      try {
        const secondPlan = await callTool(runtime, otherScheduleTurn, 'schedule_create', {
          kind: 'daily',
          localTime: '09:00',
          instruction: '检查测试',
        })
        assert.equal(secondPlan.ok, true)
        assert.equal((await scheduler.list()).length, 2)
      } finally {
        otherScheduleTurn.close()
      }

      let rememberCalls = 0
      const memoryProxy = new Proxy(memory, {
        get(target, property) {
          if (property === 'remember') {
            return async (content: string) => {
              rememberCalls += 1
              return target.remember(content)
            }
          }
          const value = Reflect.get(target, property, target)
          return typeof value === 'function' ? value.bind(target) : value
        },
      }) as MemoryStore
      const memoryRuntime = new CoordinatorToolRuntime({
        workers,
        schedules: scheduler,
        memory: memoryProxy,
        timezone: 'Asia/Shanghai',
        context: new ConversationContextStore(path.join(directory, 'contexts-memory.json')),
        ledger: new ToolActionLedger(path.join(directory, 'ledger-memory.json')),
        now: () => FIXED_NOW,
      })
      await memoryRuntime.start()
      const memoryTurn = memoryRuntime.beginTurn(
        { chatId: 'oc_private', chatType: 'p2p', sourceMessageId: 'om_memory' },
        '记住我喜欢先看结论',
      )
      try {
        const [left, right] = await Promise.all([
          callTool(memoryRuntime, memoryTurn, 'memory_write', { content: '我喜欢先看结论' }),
          callTool(memoryRuntime, memoryTurn, 'memory_write', { content: '我喜欢先看结论' }),
        ])
        assert.equal(left.ok, true)
        assert.equal(right.ok, true)
        assert.equal(rememberCalls, 1)
        const saved = await readFile(path.join(directory, 'MEMORY.md'), 'utf8')
        assert.equal(saved.match(/我喜欢先看结论/g)?.length, 1)
      } finally {
        memoryTurn.close()
        await memoryRuntime.close()
      }

      const stopTurn = runtime.beginTurn(
        { chatId: 'oc_private', chatType: 'p2p', sourceMessageId: 'om_stop' },
        '停掉 task-b',
      )
      try {
        const [left, right] = await Promise.all([
          callTool(runtime, stopTurn, 'worker_stop', { taskId: 'task-b' }),
          callTool(runtime, stopTurn, 'worker_stop', { taskId: 'task-b' }),
        ])
        assert.equal(left.ok, true)
        assert.equal(right.ok, true)
        assert.equal(workers.stops.length, 1)
        const replay = await callTool(runtime, stopTurn, 'worker_stop', { taskId: 'task-b' })
        assert.equal(replay.ok, true)
        assert.equal(workers.stops.length, 1)
      } finally {
        stopTurn.close()
      }
    } finally {
      await runtime.close()
    }
  })
})

test('R2 daily schedule triggers at different times are independent after one tool-created plan', async () => {
  await withTemp(async (directory) => {
    const workers = new StubWorkers()
    const memory = new MemoryStore(directory)
    await memory.initialize()
    const context = new ConversationContextStore(path.join(directory, 'contexts.json'))
    const current = { now: new Date('2026-12-29T00:00:00.000Z') }
    const triggered: string[] = []
    const scheduler = new Scheduler({
      store: new ScheduleStore(path.join(directory, 'schedules.json')),
      executor: async (schedule: ScheduleRecord) => {
        triggered.push(schedule.lastTriggerKey ?? '')
        return { status: 'completed', result: '定时完成', alreadySent: false }
      },
      defaultTimezone: 'Asia/Shanghai',
      now: () => current.now,
    })
    const runtime = new CoordinatorToolRuntime({
      workers,
      schedules: scheduler,
      memory,
      timezone: 'Asia/Shanghai',
      context,
      ledger: new ToolActionLedger(path.join(directory, 'tool-actions.json')),
      now: () => current.now,
    })
    await runtime.start()
    const turn = runtime.beginTurn(
      { chatId: 'oc_private', chatType: 'p2p', sourceMessageId: 'om_daily' },
      '每天九点提醒我检查测试',
    )
    try {
      const created = await callTool(runtime, turn, 'schedule_create', {
        kind: 'daily',
        localTime: '09:00',
        instruction: '检查测试',
      })
      assert.equal(created.ok, true)
      await scheduler.start(async () => {})
      current.now = new Date('2026-12-29T01:00:10.000Z')
      await scheduler.tick()
      await scheduler.waitForIdle()
      current.now = new Date('2026-12-30T01:00:10.000Z')
      await scheduler.tick()
      await scheduler.waitForIdle()
      assert.equal(triggered.length, 2)
      assert.notEqual(triggered[0], triggered[1])
    } finally {
      scheduler.stop()
      await scheduler.waitForIdle()
      turn.close()
      await runtime.close()
    }
  })
})
