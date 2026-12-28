import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

import { FeishuTaskNotifier } from '../src/runtime/task-notifier.js'
import { WorkerDispatcher } from '../src/workers/dispatcher.js'
import { TaskStore } from '../src/workers/store.js'
import {
  WorkerRunError,
  type TaskNotifier,
  type WorkerBackend,
  type WorkerHandle,
  type WorkerResult,
  type WorkerSpec,
  type WorkerTask,
} from '../src/workers/types.js'

const execFileAsync = promisify(execFile)

interface RecordedNotification {
  kind: 'progress' | 'final'
  id: string
  status: string
  chatId: string
}

class ControlledBackend implements WorkerBackend {
  readonly name = 'codex' as const
  readonly stopCalls: string[] = []
  starts = 0
  private resolveWait: ((result: WorkerResult) => void) | undefined
  private rejectWait: ((error: unknown) => void) | undefined
  private waitPromise: Promise<WorkerResult> | undefined

  async start(_spec: WorkerSpec): Promise<WorkerHandle> {
    this.starts += 1
    const waitPromise = new Promise<WorkerResult>((resolve, reject) => {
      this.resolveWait = resolve
      this.rejectWait = reject
    })
    this.waitPromise = waitPromise
    const backend = this
    return {
      async stop() {
        backend.stopCalls.push('stop')
        backend.rejectWait?.(new WorkerRunError('stopped', 'stopped'))
      },
      wait: () => waitPromise,
    }
  }

  resolve(result: WorkerResult): void {
    this.resolveWait?.(result)
  }

  fail(error: unknown): void {
    this.rejectWait?.(error)
  }

}

function notificationRecorder(): {
  notifier: TaskNotifier
  events: RecordedNotification[]
} {
  const events: RecordedNotification[] = []
  return {
    events,
    notifier: {
      async notifyProgress(task) {
        events.push({
          kind: 'progress',
          id: task.id,
          status: task.status,
          chatId: task.chatId,
        })
      },
      async notifyFinal(task) {
        events.push({
          kind: 'final',
          id: task.id,
          status: task.status,
          chatId: task.chatId,
        })
      },
    },
  }
}

async function withTemp(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mylulu-worker-notify-'))
  try {
    await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function createRepo(directory: string): Promise<string> {
  const repo = path.join(directory, 'repo')
  await mkdir(repo)
  await execFileAsync('git', ['-C', repo, 'init'])
  await execFileAsync('git', ['-C', repo, 'config', 'user.email', 'notify-test@example.invalid'])
  await execFileAsync('git', ['-C', repo, 'config', 'user.name', 'Notify Test'])
  await execFileAsync('git', ['-C', repo, 'config', 'commit.gpgsign', 'false'])
  await writeFile(path.join(repo, 'README.md'), 'base\n', 'utf8')
  await execFileAsync('git', ['-C', repo, 'add', 'README.md'])
  await execFileAsync('git', ['-C', repo, 'commit', '-m', 'initial'])
  return repo
}

async function waitFor<T>(
  read: () => T | Promise<T | undefined> | undefined,
  timeoutMs = 3_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await read()
    if (value !== undefined) return value
    await new Promise<void>((resolve) => setTimeout(resolve, 15))
  }
  throw new Error('timed out waiting for notifier state')
}

test('a long task sends one progress hint and one final notification that survives reload deduplication', { timeout: 10_000 }, async () => {
  await withTemp(async (directory) => {
    const repo = await createRepo(directory)
    const botHome = path.join(directory, 'bot-home')
    const tasksFile = path.join(botHome, 'tasks.json')
    const backend = new ControlledBackend()
    const dispatcher = new WorkerDispatcher({
      taskStore: new TaskStore(tasksFile),
      worktreeRoot: path.join(botHome, 'worktrees'),
      backends: [backend],
      timeoutMs: 5_000,
      progressDelayMs: 20,
    })
    const recorder = notificationRecorder()
    try {
      await dispatcher.initialize()
      dispatcher.setNotifier(recorder.notifier)
      const created = await dispatcher.start({
        chatId: 'oc_notify',
        projectPath: repo,
        instruction: '慢任务',
      })
      await waitFor(() => recorder.events.find((event) => event.kind === 'progress'))
      await new Promise<void>((resolve) => setTimeout(resolve, 60))
      assert.equal(
        recorder.events.filter((event) => event.kind === 'progress').length,
        1,
        'progress hint must be sent at most once',
      )
      assert.equal(recorder.events[0]?.chatId, 'oc_notify')

      const persistedProgress = new TaskStore(tasksFile)
      await persistedProgress.initialize()
      assert.ok((await persistedProgress.get(created.id))?.progressNotifiedAt)

      backend.resolve({ result: '慢任务完成' })
      await waitFor(() => recorder.events.find((event) => event.kind === 'final'))
      const completed = await waitFor(async () => {
        const task = await dispatcher.get(created.id)
        return task?.status === 'completed' ? task : undefined
      })
      assert.equal(completed.result, '慢任务完成')
      assert.equal(completed.finalNotifiedStatus, 'completed')
      assert.equal(recorder.events.filter((event) => event.kind === 'final').length, 1)

      dispatcher.setNotifier(recorder.notifier)
      await new Promise<void>((resolve) => setTimeout(resolve, 30))
      assert.equal(recorder.events.filter((event) => event.kind === 'final').length, 1)

      const restartedBackend = new ControlledBackend()
      const restarted = new WorkerDispatcher({
        taskStore: new TaskStore(tasksFile),
        worktreeRoot: path.join(botHome, 'worktrees'),
        backends: [restartedBackend],
        timeoutMs: 5_000,
        progressDelayMs: 20,
      })
      const restartedRecorder = notificationRecorder()
      try {
        await restarted.initialize()
        restarted.setNotifier(restartedRecorder.notifier)
        await new Promise<void>((resolve) => setTimeout(resolve, 30))
        assert.deepEqual(restartedRecorder.events, [])
      } finally {
        await restarted.shutdown()
      }
    } finally {
      await dispatcher.shutdown()
    }
  })
})

test('failed and stopped tasks each notify once with their final status', { timeout: 10_000 }, async () => {
  await withTemp(async (directory) => {
    const repo = await createRepo(directory)
    const botHome = path.join(directory, 'bot-home')
    const backend = new ControlledBackend()
    const dispatcher = new WorkerDispatcher({
      taskStore: new TaskStore(path.join(botHome, 'tasks.json')),
      worktreeRoot: path.join(botHome, 'worktrees'),
      backends: [backend],
      timeoutMs: 5_000,
      progressDelayMs: 0,
    })
    const recorder = notificationRecorder()
    try {
      await dispatcher.initialize()
      dispatcher.setNotifier(recorder.notifier)

      const failedStartCount = backend.starts
      const failedTask = await dispatcher.start({
        chatId: 'oc_notify',
        projectPath: repo,
        instruction: '失败任务',
      })
      await waitFor(() => (backend.starts > failedStartCount ? true : undefined))
      backend.fail(new WorkerRunError('exit', 'Worker 失败。'))
      await waitFor(() =>
        recorder.events.find(
          (event) => event.kind === 'final' && event.id === failedTask.id,
        ),
      )
      assert.equal(
        (await dispatcher.get(failedTask.id))?.status,
        'failed',
      )
      assert.equal(recorder.events.at(-1)?.status, 'failed')

      const stoppedStartCount = backend.starts
      const stoppedTask = await dispatcher.start({
        chatId: 'oc_notify',
        projectPath: repo,
        instruction: '停止任务',
      })
      await waitFor(() => (backend.starts > stoppedStartCount ? true : undefined))
      await dispatcher.stop(stoppedTask.id, 'oc_notify')
      await waitFor(() =>
        recorder.events.find(
          (event) => event.kind === 'final' && event.id === stoppedTask.id,
        ),
      )
      assert.equal((await dispatcher.get(stoppedTask.id))?.status, 'stopped')
      const stoppedEvents = recorder.events.filter((event) => event.id === stoppedTask.id)
      assert.equal(stoppedEvents.filter((event) => event.kind === 'final').length, 1)
      assert.equal(stoppedEvents.at(-1)?.status, 'stopped')
    } finally {
      await dispatcher.shutdown()
    }
  })
})

test('a slow progress update finishes before the final notification so it cannot overwrite the final card', { timeout: 10_000 }, async () => {
  await withTemp(async (directory) => {
    const repo = await createRepo(directory)
    const backend = new ControlledBackend()
    const dispatcher = new WorkerDispatcher({
      taskStore: new TaskStore(path.join(directory, 'tasks.json')),
      worktreeRoot: path.join(directory, 'worktrees'),
      backends: [backend],
      timeoutMs: 5_000,
      progressDelayMs: 15,
    })
    let markProgressStarted!: () => void
    const progressStarted = new Promise<void>((resolve) => {
      markProgressStarted = resolve
    })
    let releaseProgress!: () => void
    const progressGate = new Promise<void>((resolve) => {
      releaseProgress = resolve
    })
    const events: Array<{ kind: 'progress' | 'final'; status: string }> = []
    try {
      await dispatcher.initialize()
      dispatcher.setNotifier({
        async notifyProgress(task) {
          events.push({ kind: 'progress', status: task.status })
          markProgressStarted()
          await progressGate
        },
        async notifyFinal(task) {
          events.push({ kind: 'final', status: task.status })
        },
      })
      const created = await dispatcher.start({
        chatId: 'oc_notify',
        projectPath: repo,
        instruction: '进度通知很慢的任务',
      })
      await waitFor(() => (backend.starts === 1 ? true : undefined))
      await progressStarted

      backend.resolve({ result: '最终结果' })
      await new Promise<void>((resolve) => setTimeout(resolve, 50))
      assert.deepEqual(events, [{ kind: 'progress', status: 'running' }])
      assert.equal((await dispatcher.get(created.id))?.status, 'completed')

      releaseProgress()
      const completed = await dispatcher.waitForCompletion(created.id, 'oc_notify')
      assert.equal(completed?.status, 'completed')
      assert.deepEqual(events, [
        { kind: 'progress', status: 'running' },
        { kind: 'final', status: 'completed' },
      ])
      assert.equal(events.at(-1)?.status, 'completed')
    } finally {
      releaseProgress()
      await dispatcher.shutdown()
    }
  })
})

test('notification send failure keeps the task result intact and does not rerun the backend', { timeout: 10_000 }, async () => {
  await withTemp(async (directory) => {
    const repo = await createRepo(directory)
    const botHome = path.join(directory, 'bot-home')
    const backend = new ControlledBackend()
    const dispatcher = new WorkerDispatcher({
      taskStore: new TaskStore(path.join(botHome, 'tasks.json')),
      worktreeRoot: path.join(botHome, 'worktrees'),
      backends: [backend],
      timeoutMs: 5_000,
      progressDelayMs: 0,
    })
    let progressAttempts = 0
    let finalAttempts = 0
    let starts = 0
    const originalStart = backend.start.bind(backend)
    backend.start = async (spec) => {
      starts += 1
      return originalStart(spec)
    }
    try {
      await dispatcher.initialize()
      dispatcher.setNotifier({
        async notifyProgress() {
          progressAttempts += 1
          throw new Error('private-notify-progress-error')
        },
        async notifyFinal() {
          finalAttempts += 1
          throw new Error('private-notify-final-error')
        },
      })
      const startCount = backend.starts
      const created = await dispatcher.start({
        chatId: 'oc_notify',
        projectPath: repo,
        instruction: '通知失败不重跑',
      })
      await waitFor(() => (backend.starts > startCount ? true : undefined))
      backend.resolve({ result: '通知失败也要保留的结果' })
      const completed = await waitFor(async () => {
        const task = await dispatcher.get(created.id)
        return task?.status === 'completed' && finalAttempts > 0 ? task : undefined
      })
      assert.equal(completed.result, '通知失败也要保留的结果')
      assert.equal(completed.error, undefined)
      assert.equal(progressAttempts, 0)
      assert.equal(finalAttempts, 1)
      assert.equal(starts, 1)
    } finally {
      await dispatcher.shutdown()
    }
  })
})

test('restart marks an interrupted task needs-review and notifies that status at most once', { timeout: 10_000 }, async () => {
  await withTemp(async (directory) => {
    const tasksFile = path.join(directory, 'tasks.json')
    const seedStore = new TaskStore(tasksFile)
    await seedStore.upsert({
      id: 'task-interrupted',
      chatId: 'oc_notify',
      projectPath: '/repo',
      worktreePath: '/worktrees/task-interrupted',
      instruction: '重启中断任务',
      backend: 'dsh',
      workerSessionId: 'session-worker',
      status: 'running',
      createdAt: '2026-12-27T08:00:00.000Z',
    } satisfies WorkerTask)
    const backend = new ControlledBackend()
    const dispatcher = new WorkerDispatcher({
      taskStore: new TaskStore(tasksFile),
      worktreeRoot: path.join(directory, 'worktrees'),
      backends: [backend],
    })
    const recorder = notificationRecorder()
    try {
      await dispatcher.initialize()
      dispatcher.setNotifier(recorder.notifier)
      await waitFor(() => recorder.events.find((event) => event.kind === 'final'))
      assert.equal(recorder.events.length, 1)
      assert.equal(recorder.events[0]?.status, 'needs-review')
      assert.equal(recorder.events[0]?.chatId, 'oc_notify')
      assert.equal((await dispatcher.get('task-interrupted'))?.status, 'needs-review')

      const secondBackend = new ControlledBackend()
      const second = new WorkerDispatcher({
        taskStore: new TaskStore(tasksFile),
        worktreeRoot: path.join(directory, 'worktrees'),
        backends: [secondBackend],
      })
      const secondRecorder = notificationRecorder()
      try {
        await second.initialize()
        second.setNotifier(secondRecorder.notifier)
        await new Promise<void>((resolve) => setTimeout(resolve, 30))
        assert.deepEqual(secondRecorder.events, [])
      } finally {
        await second.shutdown()
      }
    } finally {
      await dispatcher.shutdown()
    }
  })
})

test('FeishuTaskNotifier sends plain text to the original chat with task details', async () => {
  const sent: Array<[string, string]> = []
  const notifier = new FeishuTaskNotifier({
    sendText: async (chatId, text) => {
      sent.push([chatId, text])
    },
  })
  const task: WorkerTask = {
    id: 'task-notify',
    chatId: 'oc_notify',
    projectPath: '/repo',
    worktreePath: '/worktrees/task-notify',
    instruction: '通知格式',
    backend: 'codex',
    status: 'completed',
    result: '完成结果',
    createdAt: '2026-12-27T08:00:00.000Z',
  }
  await notifier.notifyProgress({ ...task, status: 'running' })
  await notifier.notifyFinal(task)

  assert.equal(sent.length, 2)
  assert.equal(sent[0]?.[0], 'oc_notify')
  assert.match(sent[0]?.[1] ?? '', /仍在运行/)
  assert.equal(sent[1]?.[0], 'oc_notify')
  assert.match(sent[1]?.[1] ?? '', /已完成/)
  assert.match(sent[1]?.[1] ?? '', /完成结果/)
  assert.match(sent[1]?.[1] ?? '', /\/result task-notify/)
})
