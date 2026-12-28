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
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mylulu-n1-'))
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
    for (const [id, instruction] of [
      ['task-check', '代码检查'],
      ['task-test', '补测试'],
    ] as const) {
      this.tasks.set(id, {
        id,
        chatId: 'oc_private',
        projectPath: '/repo',
        worktreePath: `/worktrees/${id}`,
        instruction,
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
      body: JSON.stringify({ tool, args, callId: 'call_n1' }),
    })
    return (await response.json()) as ToolActionResult
  } finally {
    turn.close()
  }
}

test('N1 information, negation, state questions and translations do not cause side effects', async () => {
  await withTemp(async (directory) => {
    const { runtime, workers, memory, scheduler } = await setup(directory)
    try {
      const start = await callTool(runtime, '先别修改 demo', 'worker_start', {
        project: '/repo',
        instruction: '修改 demo',
      })
      assert.equal(start.ok, false)
      assert.equal(workers.starts.length, 0)

      const statusQuestion = await callTool(
        runtime,
        'demo 的测试跑完了吗？',
        'worker_start',
        { project: '/repo', instruction: '跑测试' },
      )
      assert.equal(statusQuestion.ok, false)
      assert.equal(workers.starts.length, 0)

      const stopQuestion = await callTool(
        runtime,
        '任务停止了吗？',
        'worker_stop',
        { taskId: 'task-check' },
      )
      assert.equal(stopQuestion.ok, false)
      assert.equal(workers.stops.length, 0)
      assert.equal(workers.tasks.get('task-check')?.status, 'running')

      const memoryBefore = await readFile(path.join(directory, 'MEMORY.md'), 'utf8')
      const memoryQuestion = await callTool(
        runtime,
        '你还记住了哪些偏好？',
        'memory_write',
        { content: 'N1-不应保存' },
      )
      assert.equal(memoryQuestion.ok, false)
      assert.equal(await readFile(path.join(directory, 'MEMORY.md'), 'utf8'), memoryBefore)

      const translation = await callTool(
        runtime,
        '把“每天九点提醒我”翻译成英文',
        'schedule_create',
        { kind: 'daily', localTime: '09:00', instruction: '提醒我' },
      )
      assert.equal(translation.ok, false)
      assert.equal((await scheduler.list()).length, 0)

      const difference = await callTool(
        runtime,
        '取消提醒和停止开发任务有什么区别？',
        'worker_stop',
        { taskId: 'task-check' },
      )
      assert.equal(difference.ok, false)
      assert.equal(workers.stops.length, 0)
      assert.equal(workers.tasks.get('task-check')?.status, 'running')
    } finally {
      await runtime.close()
    }
  })
})

test('N1 constraints allow read-only delegation while excluding a named stop target', async () => {
  await withTemp(async (directory) => {
    const { runtime, workers, memory } = await setup(directory)
    try {
      const readOnly = await callTool(
        runtime,
        '这次只检查，别改文件',
        'worker_start',
        { project: '/repo', instruction: '只检查测试入口，不要改文件' },
      )
      assert.equal(readOnly.ok, true)
      assert.equal(workers.starts.length, 1)
      assert.match(workers.starts[0]?.instruction ?? '', /别改文件|不要改文件/)

      const remember = await callTool(
        runtime,
        '以后回答先给结论，帮我记住',
        'memory_write',
        { content: '以后回答先给结论' },
      )
      assert.equal(remember.ok, true)
      assert.match(await readFile(path.join(directory, 'MEMORY.md'), 'utf8'), /先给结论/)

      const stopWrong = await callTool(
        runtime,
        '别停代码检查，停补测试的那个',
        'worker_stop',
        { taskId: 'task-check' },
      )
      assert.equal(stopWrong.ok, false)
      assert.equal(workers.stops.length, 0)
      assert.equal(workers.tasks.get('task-check')?.status, 'running')

      const stopRight = await callTool(
        runtime,
        '别停代码检查，停补测试的那个',
        'worker_stop',
        { taskId: 'task-test' },
      )
      assert.equal(stopRight.ok, true)
      assert.equal(workers.stops.length, 1)
      assert.equal(workers.stops[0], 'task-test')
      assert.equal(workers.tasks.get('task-check')?.status, 'running')
      assert.equal(workers.tasks.get('task-test')?.status, 'stopped')
      assert.match((await memory.loadContext()).memory, /先给结论/)
    } finally {
      await runtime.close()
    }
  })
})
