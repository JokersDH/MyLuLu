import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { MemoryStore } from '../src/memory/store.js'
import { ConversationContextStore } from '../src/runtime/conversation-context.js'
import { Scheduler } from '../src/schedules/scheduler.js'
import { ScheduleStore } from '../src/schedules/store.js'
import { ToolActionLedger, type ToolActionResult } from '../src/tools/action-ledger.js'
import { CoordinatorToolRuntime } from '../src/tools/runtime.js'
import type { WorkerRequest, WorkerTask } from '../src/workers/types.js'

const FIXED_NOW = new Date('2026-12-29T00:00:00.000Z')

async function withTemp(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mylulu-r1-'))
  try {
    await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

class StubWorkers {
  readonly starts: WorkerRequest[] = []
  readonly stops: string[] = []
  readonly tasks = new Map<string, WorkerTask>()

  constructor() {
    for (const id of ['task-a', 'task-b']) {
      this.tasks.set(id, {
        id,
        chatId: 'oc_private',
        projectPath: '/repo',
        worktreePath: `/worktrees/${id}`,
        instruction: `旧任务 ${id}`,
        backend: 'codex',
        status: 'running',
        createdAt: FIXED_NOW.toISOString(),
      })
    }
  }

  async start(request: WorkerRequest): Promise<WorkerTask> {
    this.starts.push(request)
    const id = `new-task-${this.starts.length}`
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
    return [...this.tasks.values()].map((task) => ({ ...task }))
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

async function setup(directory: string) {
  const workers = new StubWorkers()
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
    ledger: new ToolActionLedger(path.join(directory, 'tool-actions.json')),
    now: () => FIXED_NOW,
  })
  await runtime.start()
  return { runtime, workers, memory, scheduler, context }
}

async function callTool(
  runtime: CoordinatorToolRuntime,
  userText: string,
  tool: string,
  args: Record<string, unknown> = {},
  sourceMessageId = `om_${Math.random()}`,
): Promise<ToolActionResult> {
  const turn = runtime.beginTurn(
    { chatId: 'oc_private', chatType: 'p2p', sourceMessageId },
    userText,
  )
  try {
    const response = await fetch(turn.env.MYLULU_TOOL_URL ?? '', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${turn.env.MYLULU_TOOL_TOKEN}`,
      },
      body: JSON.stringify({ tool, args, callId: 'call_r1' }),
    })
    return (await response.json()) as ToolActionResult
  } finally {
    turn.close()
  }
}

test('R1 teaching, negative and quoted messages do not start, stop, schedule or write memory', async () => {
  await withTemp(async (directory) => {
    const { runtime, workers, memory, scheduler } = await setup(directory)
    try {
      const started = await callTool(
        runtime,
        '教我怎么用 /task',
        'worker_start',
        { project: '/repo', instruction: '补测试' },
      )
      assert.equal(started.ok, false)
      assert.equal(workers.starts.length, 0)

      const stopped = await callTool(
        runtime,
        '不要停止任务',
        'worker_stop',
        { taskId: 'task-a' },
      )
      assert.equal(stopped.ok, false)
      assert.equal(workers.stops.length, 0)
      assert.equal(workers.tasks.get('task-a')?.status, 'running')

      const rememberedBefore = await readFile(path.join(directory, 'MEMORY.md'), 'utf8')
      const written = await callTool(
        runtime,
        '不要记住这条偏好',
        'memory_write',
        { content: '这条偏好不应被保存' },
      )
      assert.equal(written.ok, false)
      assert.equal(await readFile(path.join(directory, 'MEMORY.md'), 'utf8'), rememberedBefore)

      const scheduled = await callTool(
        runtime,
        '如何创建每日提醒？先别设置',
        'schedule_create',
        { kind: 'daily', localTime: '09:00', instruction: '提醒我检查' },
      )
      assert.equal(scheduled.ok, false)
      assert.equal((await scheduler.list()).length, 0)

      const separatedNegation = await callTool(
        runtime,
        '不要把 task-a 停掉',
        'worker_stop',
        { taskId: 'task-a' },
      )
      assert.equal(separatedNegation.ok, false)
      assert.equal(workers.stops.length, 0)
      assert.equal(workers.tasks.get('task-a')?.status, 'running')

      const quoted = await callTool(
        runtime,
        '帮我解释“停掉刚才的任务”这句话',
        'worker_stop',
        { taskId: 'task-a' },
      )
      assert.equal(quoted.ok, false)
      assert.equal(workers.stops.length, 0)
      assert.equal(workers.tasks.get('task-a')?.status, 'running')
    } finally {
      await runtime.close()
    }
  })
})

test('R1 explicit delegation with a non-commit constraint starts once and preserves the constraint', async () => {
  await withTemp(async (directory) => {
    const { runtime, workers, context } = await setup(directory)
    try {
      const started = await callTool(
        runtime,
        '给 demo 补一个测试，不要提交',
        'worker_start',
        { project: '/repo', backend: 'dsh', instruction: '补一个测试' },
      )
      assert.equal(started.ok, true)
      assert.equal(workers.starts.length, 1)
      assert.match(workers.starts[0]?.instruction ?? '', /补一个测试/)
      assert.match(workers.starts[0]?.instruction ?? '', /不要提交/)
      assert.equal((await context.get('oc_private')).lastTaskId, 'new-task-1')
    } finally {
      await runtime.close()
    }
  })
})

test('R1 "do not stop A, stop B" only allows stopping the explicitly requested B', async () => {
  await withTemp(async (directory) => {
    const { runtime, workers } = await setup(directory)
    try {
      const rejected = await callTool(
        runtime,
        '不要停 task-a，停 task-b',
        'worker_stop',
        { taskId: 'task-a' },
      )
      assert.equal(rejected.ok, false)
      assert.equal(workers.stops.length, 0)
      assert.equal(workers.tasks.get('task-a')?.status, 'running')
      assert.equal(workers.tasks.get('task-b')?.status, 'running')

      const allowed = await callTool(
        runtime,
        '不要停 task-a，停 task-b',
        'worker_stop',
        { taskId: 'task-b' },
      )
      assert.equal(allowed.ok, true)
      assert.equal(workers.stops.length, 1)
      assert.equal(workers.stops[0], 'task-b')
      assert.equal(workers.tasks.get('task-a')?.status, 'running')
      assert.equal(workers.tasks.get('task-b')?.status, 'stopped')
    } finally {
      await runtime.close()
    }
  })
})

test('R1 positive stop, schedule and memory requests still execute', async () => {
  await withTemp(async (directory) => {
    const { runtime, workers, memory, scheduler } = await setup(directory)
    try {
      const stopped = await callTool(runtime, '停掉 task-b', 'worker_stop', {
        taskId: 'task-b',
      })
      assert.equal(stopped.ok, true)
      assert.equal(workers.stops.length, 1)

      const scheduled = await callTool(
        runtime,
        '每天九点提醒我检查测试',
        'schedule_create',
        { kind: 'daily', localTime: '09:00', instruction: '检查测试' },
      )
      assert.equal(scheduled.ok, true)
      assert.equal((await scheduler.list()).length, 1)

      const written = await callTool(
        runtime,
        '记住我喜欢先看结论',
        'memory_write',
        { content: '我喜欢先看结论' },
      )
      assert.equal(written.ok, true)
      assert.match(await readFile(path.join(directory, 'MEMORY.md'), 'utf8'), /我喜欢先看结论/)
      assert.equal((await memory.loadContext()).memory.includes('我喜欢先看结论'), true)
    } finally {
      await runtime.close()
    }
  })
})
