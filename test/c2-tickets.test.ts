import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

import { buildTaskCard } from '../src/runtime/task-card.js'
import { TicketStore } from '../src/workers/store.js'
import { TaskStore } from '../src/workers/store.js'
import { ComputerBackend } from '../src/workers/computer.js'
import { WorkerDispatcher } from '../src/workers/dispatcher.js'
import { WorkerRunError } from '../src/workers/types.js'
import type {
  WorkerBackend,
  WorkerHandle,
  WorkerResult,
  WorkerSpec,
  WorkerTask,
} from '../src/workers/types.js'

const execFileAsync = promisify(execFile)

async function withTemp(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mylulu-ticket-'))
  try {
    await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function initRepo(repo: string): Promise<void> {
  await mkdir(repo, { recursive: true })
  await execFileAsync('git', ['-C', repo, 'init'])
  await execFileAsync('git', ['-C', repo, 'config', 'user.email', 'ticket-test@example.invalid'])
  await execFileAsync('git', ['-C', repo, 'config', 'user.name', 'Ticket Test'])
  await execFileAsync('git', ['-C', repo, 'config', 'commit.gpgsign', 'false'])
  await writeFile(path.join(repo, 'README.md'), 'base\n', 'utf8')
  await execFileAsync('git', ['-C', repo, 'add', 'README.md'])
  await execFileAsync('git', ['-C', repo, 'commit', '-m', 'initial'])
}

async function waitFor<T>(
  read: () => Promise<T | undefined>,
  timeoutMs = 8_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await read()
    if (value !== undefined) return value
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
  }
  throw new Error('timed out waiting for Ticket state')
}

class ControlledBackend implements WorkerBackend {
  readonly starts: WorkerSpec[] = []
  readonly stopCalls: string[] = []
  private resolveWait: ((result: WorkerResult) => void) | undefined
  private rejectWait: ((error: unknown) => void) | undefined

  constructor(readonly name: 'codex' | 'dsh') {}

  async start(spec: WorkerSpec): Promise<WorkerHandle> {
    this.starts.push(spec)
    const promise = new Promise<WorkerResult>((resolve, reject) => {
      this.resolveWait = resolve
      this.rejectWait = reject
    })
    const backend = this
    return {
      async stop() {
        backend.stopCalls.push(spec.taskId)
        backend.rejectWait?.(new WorkerRunError('stopped', 'stopped'))
      },
      wait: () => promise,
    }
  }

  resolve(result: WorkerResult): void {
    this.resolveWait?.(result)
  }

  fail(error: unknown): void {
    this.rejectWait?.(error)
  }
}

class ImmediateBackend implements WorkerBackend {
  readonly starts: WorkerSpec[] = []
  constructor(readonly name: 'codex' | 'dsh') {}
  async start(spec: WorkerSpec): Promise<WorkerHandle> {
    this.starts.push(spec)
    return {
      stop() {},
      async wait() {
        return { result: `${spec.backend.toUpperCase()}_READY` }
      },
    }
  }
}

function legacyTask(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'task-legacy',
    chatId: 'oc_legacy',
    projectPath: '/repo',
    worktreePath: '/worktrees/task-legacy',
    instruction: '历史任务',
    backend: 'codex',
    status: 'completed',
    result: '旧结果',
    createdAt: '2026-12-27T08:00:00.000Z',
    finishedAt: '2026-12-27T08:01:00.000Z',
    ...overrides,
  }
}

test('legacy tasks.json records load with default Ticket, Mandate, Report and Assignment fields', async () => {
  await withTemp(async (directory) => {
    const file = path.join(directory, 'tasks.json')
    await writeFile(file, JSON.stringify([legacyTask()]), 'utf8')
    const store = new TicketStore(new TaskStore(file))
    await store.initialize()
    const tickets = await store.list()
    assert.equal(tickets.length, 1)
    const ticket = tickets[0]
    assert.ok(ticket)
    assert.equal(ticket.id, 'task-legacy')
    assert.equal(ticket.source, 'feishu')
    assert.equal(ticket.accessMode, 'workspace')
    assert.equal(ticket.workDirectory, '/worktrees/task-legacy')
    assert.equal(ticket.backend, 'codex')
    assert.equal(ticket.mandate.requestedBy, 'oc_legacy')
    assert.equal(ticket.mandate.scope, 'workspace:/worktrees/task-legacy')
    assert.equal(ticket.updatedAt, '2026-12-27T08:01:00.000Z')
    assert.deepEqual(ticket.assignments, [])
    assert.deepEqual(ticket.reports, [])
    assert.equal(ticket.subscription?.active, false)
    assert.equal(ticket.lastReport, undefined)

    const loaded = await new TaskStore(file).get('task-legacy')
    assert.equal(loaded?.ticketId, 'task-legacy')
    assert.equal(loaded?.workDirectory, '/worktrees/task-legacy')
    assert.equal(loaded?.mandate?.requestedBy, 'oc_legacy')
  })
})

test('Computer, Codex and DSH tasks all expose the same Ticket/Assignment interface and structured reports', { timeout: 15_000 }, async () => {
  await withTemp(async (directory) => {
    const repo = path.join(directory, 'repo')
    await initRepo(repo)
    const computerDirectory = path.join(directory, 'computer-work')
    await mkdir(computerDirectory)
    const codex = new ImmediateBackend('codex')
    const dsh = new ImmediateBackend('dsh')
    const dispatcher = new WorkerDispatcher({
      taskStore: new TaskStore(path.join(directory, 'tasks.json')),
      worktreeRoot: path.join(directory, 'worktrees'),
      backends: [codex, dsh, new ComputerBackend({ workingRoot: directory })],
      timeoutMs: 10_000,
      progressDelayMs: 0,
    })
    try {
      await dispatcher.initialize()
      const codexTask = await dispatcher.start({
        chatId: 'oc_tickets',
        projectPath: repo,
        instruction: 'Codex 任务',
        backend: 'codex',
        sourceMessageId: 'om_codex',
      })
      const dshTask = await dispatcher.start({
        chatId: 'oc_tickets',
        projectPath: repo,
        instruction: 'DSH 任务',
        backend: 'dsh',
        sourceMessageId: 'om_dsh',
      })
      const computerTask = await dispatcher.start({
        chatId: 'oc_tickets',
        projectPath: '',
        workDirectory: computerDirectory,
        accessMode: 'computer',
        backend: 'computer',
        instruction: 'Computer 任务',
        operations: [{ op: 'list', path: '.' }],
        sourceMessageId: 'om_computer',
      })
      for (const task of [codexTask, dshTask, computerTask]) {
        const completed = await waitFor(async () => {
          const current = await dispatcher.get(task.id, 'oc_tickets')
          return current?.status === 'completed' ? current : undefined
        })
        assert.equal(completed.ticketId, completed.id)
        assert.ok(completed.assignmentId)
        assert.equal(completed.assignments?.length, 1)
        assert.equal(completed.assignments?.[0]?.status, 'ended')
        assert.equal(completed.assignments?.[0]?.executor, completed.backend)
        assert.equal(completed.reports?.[0]?.state, 'ready')
        assert.equal(completed.lastReport?.state, 'ready')
        assert.equal(completed.subscription?.active, false)
        const ticket = await dispatcher.getTicket(task.id, 'oc_tickets')
        assert.ok(ticket)
        assert.equal(ticket.backend, completed.backend)
        assert.equal(ticket.assignments.length, 1)
        assert.equal(ticket.mandate.sourceMessageId, `om_${completed.backend === 'computer' ? 'computer' : completed.backend}`)
        assert.equal(ticket.lastReport?.state, 'ready')
      }
      const all = await dispatcher.listTickets('oc_tickets')
      assert.equal(all.length, 3)
      assert.deepEqual(new Set(all.map((ticket) => ticket.backend)), new Set(['codex', 'dsh', 'computer']))
      const computerTicket = all.find((ticket) => ticket.backend === 'computer')
      assert.equal(computerTicket?.accessMode, 'computer')
      assert.equal(computerTicket?.workDirectory, await realpath(computerDirectory))
      assert.equal(computerTicket?.projectPath, await realpath(computerDirectory))
    } finally {
      await dispatcher.shutdown()
    }
  })
})

test('a Ticket has at most one running Assignment; retry creates a new Assignment, preserves reports and supports explicit backend switching', { timeout: 15_000 }, async () => {
  await withTemp(async (directory) => {
    const repo = path.join(directory, 'repo')
    await initRepo(repo)
    const codex = new ControlledBackend('codex')
    const dsh = new ImmediateBackend('dsh')
    const dispatcher = new WorkerDispatcher({
      taskStore: new TaskStore(path.join(directory, 'tasks.json')),
      worktreeRoot: path.join(directory, 'worktrees'),
      backends: [codex, dsh],
      timeoutMs: 10_000,
      progressDelayMs: 0,
    })
    try {
      await dispatcher.initialize()
      const created = await dispatcher.start({
        chatId: 'oc_private',
        projectPath: repo,
        instruction: '第一轮检查',
        backend: 'codex',
        sourceMessageId: 'om_same_source',
      })
      const firstAssignment = created.assignmentId
      assert.ok(firstAssignment)
      assert.equal(created.assignments?.length, 1)

      await assert.rejects(
        () => dispatcher.retryTicket(created.id, { chatId: 'oc_private', backend: 'dsh' }),
        /运行中的 Assignment|不能同时/,
      )
      assert.equal(created.assignments?.length, 1)
      assert.equal(dsh.starts.length, 0)

      // Replaying the same source/target does not create another Ticket or Assignment.
      const replay = await dispatcher.start({
        chatId: 'oc_private',
        projectPath: repo,
        instruction: '第一轮检查',
        backend: 'codex',
        sourceMessageId: 'om_same_source',
      })
      assert.equal(replay.id, created.id)
      assert.equal(codex.starts.length, 1)
      assert.equal(replay.assignments?.length, 1)

      const waiting = await dispatcher.recordReport(
        created.id,
        {
          state: 'waiting',
          summary: '等待用户回答',
          question: '要检查哪个目录？',
          at: new Date().toISOString(),
        },
        { status: 'waiting', chatId: 'oc_private' },
      )
      assert.equal(waiting?.status, 'waiting')
      assert.match(JSON.stringify(buildTaskCard(waiting!)), /等待中（waiting）/)
      const blocked = await dispatcher.recordReport(
        created.id,
        { state: 'blocked', summary: '被阻塞', at: new Date().toISOString() },
        { status: 'blocked', chatId: 'oc_private' },
      )
      assert.equal(blocked?.status, 'blocked')

      codex.resolve({ result: '第一轮完成', workDirectory: '', changedPaths: ['one.txt'] })
      const firstDone = await waitFor(async () => {
        const task = await dispatcher.get(created.id, 'oc_private')
        return task?.status === 'completed' ? task : undefined
      })
      assert.equal(firstDone.result, '第一轮完成')
      assert.equal(firstDone.reports?.at(-1)?.state, 'ready')
      assert.equal(firstDone.reports?.at(-1)?.changedPaths?.[0], 'one.txt')
      assert.equal(firstDone.assignments?.[0]?.status, 'ended')

      const retried = await dispatcher.retryTicket(created.id, {
        chatId: 'oc_private',
        backend: 'dsh',
        instruction: '补充检查日志',
        sourceMessageId: 'om_retry',
      })
      assert.ok(retried)
      assert.equal(retried.id, created.id)
      assert.equal(retried.backend, 'dsh')
      assert.equal(retried.assignments?.length, 2)
      assert.notEqual(retried.assignmentId, firstAssignment)
      assert.match(retried.instruction, /补充检查日志/)
      assert.equal(dsh.starts.length, 1)
      assert.equal(dsh.starts[0]?.taskId, created.id)
      const secondDone = await waitFor(async () => {
        const task = await dispatcher.get(created.id, 'oc_private')
        return task?.status === 'completed' && task.assignmentId !== firstAssignment
          ? task
          : undefined
      })
      assert.equal(secondDone.result, 'DSH_READY')
      assert.equal(secondDone.assignments?.length, 2)
      assert.equal(secondDone.assignments?.[0]?.status, 'ended')
      assert.equal(secondDone.assignments?.[1]?.status, 'ended')
      assert.equal(secondDone.assignments?.[1]?.executor, 'dsh')
      assert.equal((secondDone.reports?.length ?? 0) >= 3, true)
      assert.equal(
        secondDone.reports?.some((report) => report.summary === '第一轮完成'),
        true,
      )
    } finally {
      await dispatcher.shutdown()
    }
  })
})

test('restart marks a running Computer Ticket needs-review without rerunning the backend', { timeout: 15_000 }, async () => {
  await withTemp(async (directory) => {
    const file = path.join(directory, 'tasks.json')
    const computerDirectory = path.join(directory, 'computer')
    await mkdir(computerDirectory)
    const seed = new TaskStore(file)
    await seed.upsert({
      id: 'task-interrupted-computer',
      ticketId: 'task-interrupted-computer',
      source: 'feishu',
      chatId: 'oc_private',
      projectPath: computerDirectory,
      worktreePath: computerDirectory,
      workDirectory: computerDirectory,
      accessMode: 'computer',
      instruction: '中断的电脑任务',
      backend: 'computer',
      status: 'running',
      createdAt: '2026-12-30T01:00:00.000Z',
      startedAt: '2026-12-30T01:00:01.000Z',
      assignmentId: 'assign-old',
      assignments: [
        {
          id: 'assign-old',
          ticketId: 'task-interrupted-computer',
          executor: 'computer',
          status: 'running',
          startedAt: '2026-12-30T01:00:01.000Z',
          backend: 'computer',
          accessMode: 'computer',
          workDirectory: computerDirectory,
        },
      ],
      mandate: {
        requestedBy: 'oc_private',
        scope: `computer:${computerDirectory}`,
      },
      subscription: {
        active: true,
        source: 'feishu',
        chatId: 'oc_private',
        createdAt: '2026-12-30T01:00:00.000Z',
      },
    } satisfies WorkerTask)

    let starts = 0
    const backend: WorkerBackend = {
      name: 'computer',
      async start() {
        starts += 1
        return { stop() {}, async wait() { return { result: 'should-not-run' } } }
      },
    }
    const dispatcher = new WorkerDispatcher({
      taskStore: new TaskStore(file),
      worktreeRoot: path.join(directory, 'worktrees'),
      backends: [backend],
      timeoutMs: 10_000,
    })
    try {
      await dispatcher.initialize()
      const ticket = await dispatcher.getTicket('task-interrupted-computer', 'oc_private')
      assert.ok(ticket)
      assert.equal(ticket.status, 'needs-review')
      assert.equal(ticket.accessMode, 'computer')
      assert.equal(ticket.workDirectory, computerDirectory)
      assert.equal(ticket.subscription?.active, false)
      assert.equal(ticket.assignments[0]?.status, 'ended')
      assert.equal(ticket.lastReport?.state, 'blocked')
      assert.match(ticket.lastReport?.summary ?? '', /重启/)
      assert.equal(starts, 0)
    } finally {
      await dispatcher.shutdown()
    }
  })
})

test('failed and stopped Tickets record structured reports and only one terminal state', { timeout: 15_000 }, async () => {
  await withTemp(async (directory) => {
    const repo = path.join(directory, 'repo')
    await initRepo(repo)
    const codex = new ControlledBackend('codex')
    const dispatcher = new WorkerDispatcher({
      taskStore: new TaskStore(path.join(directory, 'tasks.json')),
      worktreeRoot: path.join(directory, 'worktrees'),
      backends: [codex],
      timeoutMs: 10_000,
      progressDelayMs: 0,
    })
    try {
      await dispatcher.initialize()
      const failedTask = await dispatcher.start({
        chatId: 'oc_private',
        projectPath: repo,
        instruction: '会失败的任务',
        backend: 'codex',
      })
      codex.fail(new WorkerRunError('exit', 'Worker 失败。'))
      const failed = await waitFor(async () => {
        const task = await dispatcher.get(failedTask.id, 'oc_private')
        return task?.status === 'failed' ? task : undefined
      })
      assert.equal(failed.lastReport?.state, 'failed')
      assert.equal(failed.assignments?.[0]?.status, 'ended')
      assert.match(failed.lastReport?.summary ?? '', /Worker 失败/)

      const stopStart = codex.starts.length
      const stoppedTask = await dispatcher.start({
        chatId: 'oc_private',
        projectPath: repo,
        instruction: '会停止的任务',
        backend: 'codex',
      })
      await waitFor(async () => (codex.starts.length > stopStart ? true : undefined))
      await dispatcher.stop(stoppedTask.id, 'oc_private')
      const stopped = await waitFor(async () => {
        const task = await dispatcher.get(stoppedTask.id, 'oc_private')
        return task?.lastReport ? task : undefined
      })
      assert.equal(stopped.status, 'stopped')
      assert.equal(stopped.lastReport?.state, 'dropped')
      assert.equal(stopped.stopReason, '用户请求停止')
      assert.equal(stopped.assignments?.[0]?.status, 'ended')
    } finally {
      await dispatcher.shutdown()
    }
  })
})

test('a waiting WorkerReport ends the Assignment, keeps the Ticket subscribed, and a follow-up resumes it in a new Assignment', { timeout: 15_000 }, async () => {
  await withTemp(async (directory) => {
    const repo = path.join(directory, 'repo')
    await initRepo(repo)
    const resolvers: Array<(result: WorkerResult) => void> = []
    const starts: WorkerSpec[] = []
    const backend: WorkerBackend = {
      name: 'codex',
      async start(spec) {
        starts.push(spec)
        const promise = new Promise<WorkerResult>((resolve) => {
          resolvers.push(resolve)
        })
        return { stop() {}, wait: () => promise }
      },
    }
    const dispatcher = new WorkerDispatcher({
      taskStore: new TaskStore(path.join(directory, 'tasks.json')),
      worktreeRoot: path.join(directory, 'worktrees'),
      backends: [backend],
      timeoutMs: 10_000,
      progressDelayMs: 0,
    })
    try {
      await dispatcher.initialize()
      const created = await dispatcher.start({
        chatId: 'oc_private',
        projectPath: repo,
        instruction: '需要用户补充信息的任务',
        backend: 'codex',
      })
      await waitFor(async () => (starts.length === 1 ? true : undefined))
      resolvers[0]?.({
        result: '需要更多信息',
        report: {
          state: 'waiting',
          summary: '需要更多信息',
          question: '要检查哪个目录？',
          at: new Date().toISOString(),
        },
      })
      const waiting = await waitFor(async () => {
        const task = await dispatcher.get(created.id, 'oc_private')
        return task?.status === 'waiting' ? task : undefined
      })
      assert.equal(waiting.lastReport?.state, 'waiting')
      assert.equal(waiting.lastReport?.question, '要检查哪个目录？')
      assert.equal(waiting.assignments?.[0]?.status, 'ended')
      assert.equal(waiting.subscription?.active, true)
      assert.equal(waiting.finishedAt, undefined)

      const resumed = await dispatcher.followUp(created.id, {
        chatId: 'oc_private',
        text: '检查 Desktop 目录',
        messageId: 'om_resume_waiting',
      })
      assert.equal(resumed.ok, true)
      assert.equal(resumed.handled, true)
      const running = await waitFor(async () => {
        const task = await dispatcher.get(created.id, 'oc_private')
        return task?.assignments?.length === 2 ? task : undefined
      })
      assert.equal(running.status, 'running')
      assert.match(running.instruction, /检查 Desktop 目录/)
      assert.equal(starts.length, 2)
      resolvers[1]?.({ result: 'WAITING_RESUMED_OK' })
      const done = await waitFor(async () => {
        const task = await dispatcher.get(created.id, 'oc_private')
        return task?.status === 'completed' ? task : undefined
      })
      assert.equal(done.result, 'WAITING_RESUMED_OK')
      assert.equal(
        done.reports?.some((report) => report.state === 'waiting'),
        true,
      )
      assert.equal(done.reports?.at(-1)?.state, 'ready')
      assert.equal(done.assignments?.length, 2)
      assert.equal(done.assignments?.every((assignment) => assignment.status === 'ended'), true)
    } finally {
      await dispatcher.shutdown()
    }
  })
})
