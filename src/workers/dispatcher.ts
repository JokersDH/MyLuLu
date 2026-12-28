import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { access, mkdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { TaskStore } from './store.js'
import { sanitizedWorkerEnv } from './process.js'
import {
  WorkerError,
  WorkerRunError,
  cloneWorkerTask,
  limitWorkerResult,
  type WorkerBackend,
  type WorkerBackendName,
  type WorkerHandle,
  type WorkerManager,
  type WorkerRequest,
  type WorkerSpec,
  type WorkerTask,
  type TaskNotifier,
} from './types.js'

const execFileAsync = promisify(execFile)
const DEFAULT_TIMEOUT_MS = 30 * 60_000

export interface WorkerDispatcherOptions {
  taskStore: TaskStore
  worktreeRoot: string
  backends: WorkerBackend[]
  timeoutMs?: number
  progressDelayMs?: number
  env?: NodeJS.ProcessEnv
  onComplete?: (task: WorkerTask) => Promise<void> | void
  notifier?: TaskNotifier
}

interface ActiveRun {
  handle?: WorkerHandle
  stopRequested: boolean
  timedOut: boolean
  timeoutTimer?: NodeJS.Timeout
  progressTimer?: NodeJS.Timeout
  progressTask?: Promise<void>
  done: Promise<void>
  resolveDone: () => void
}

function createActiveRun(): ActiveRun {
  let resolveDone!: () => void
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve
  })
  return { stopRequested: false, timedOut: false, done, resolveDone }
}

function expandProjectPath(value: string): string {
  const home = process.env.HOME || os.homedir()
  if (value === '~') return home
  if (value.startsWith('~/')) return path.join(home, value.slice(2))
  return path.resolve(value)
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target)
    return true
  } catch {
    return false
  }
}

function taskMatches(
  task: WorkerTask,
  chatId?: string,
  threadId?: string,
): boolean {
  if (chatId !== undefined && task.chatId !== chatId) return false
  if (chatId !== undefined || threadId !== undefined) {
    return (task.threadId ?? undefined) === (threadId ?? undefined)
  }
  return true
}

export class WorkerDispatcher implements WorkerManager {
  private readonly tasks = new Map<string, WorkerTask>()
  private readonly active = new Map<string, ActiveRun>()
  private readonly backends = new Map<WorkerBackendName, WorkerBackend>()
  private readonly worktreeRoot: string
  private readonly timeoutMs: number
  private readonly progressDelayMs: number
  private readonly baseEnv: NodeJS.ProcessEnv
  private shuttingDown = false
  private initializePromise: Promise<void> | undefined
  private notifier: TaskNotifier | undefined

  constructor(private readonly options: WorkerDispatcherOptions) {
    if (!options.worktreeRoot.trim()) {
      throw new TypeError('worktreeRoot must not be blank')
    }
    this.worktreeRoot = path.resolve(options.worktreeRoot)
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.progressDelayMs = options.progressDelayMs ?? 60_000
    this.baseEnv = options.env ?? process.env
    this.notifier = options.notifier
    if (!Number.isFinite(this.timeoutMs) || this.timeoutMs <= 0) {
      throw new RangeError('timeoutMs must be a positive finite number')
    }
    if (!Number.isFinite(this.progressDelayMs) || this.progressDelayMs < 0) {
      throw new RangeError('progressDelayMs must be a non-negative finite number')
    }
    for (const backend of options.backends) {
      if (this.backends.has(backend.name)) {
        throw new TypeError(`duplicate Worker backend: ${backend.name}`)
      }
      this.backends.set(backend.name, backend)
    }
    if (this.backends.size === 0) {
      throw new TypeError('at least one Worker backend is required')
    }
  }

  async initialize(): Promise<void> {
    if (!this.initializePromise) {
      this.initializePromise = (async () => {
        await this.options.taskStore.initialize()
        await this.options.taskStore.markRunningAsNeedsReview()
        for (const task of await this.options.taskStore.list()) {
          this.tasks.set(task.id, task)
        }
      })()
      this.initializePromise.catch(() => {
        this.initializePromise = undefined
      })
    }
    await this.initializePromise
  }

  async start(request: WorkerRequest): Promise<WorkerTask> {
    await this.initialize()
    if (this.shuttingDown) {
      throw new WorkerError('lifecycle', 'MyLuLu 正在停止，不能启动新任务。')
    }
    if (!request.instruction.trim()) {
      throw new WorkerError('invalid-request', '任务描述不能为空。')
    }
    const backendName: WorkerBackendName = request.backend ?? 'codex'
    if (!this.backends.has(backendName)) {
      throw new WorkerError('invalid-request', `未配置 Worker 后端：${backendName}。`)
    }

    const root = await this.resolveProjectRoot(request.projectPath)
    const baseCommit = await this.resolveHead(root)
    const { id, worktreePath } = await this.createWorktree(root, baseCommit)
    const task: WorkerTask = {
      id,
      chatId: request.chatId,
      projectPath: root,
      worktreePath,
      baseCommit,
      instruction: request.instruction.trim(),
      backend: backendName,
      status: 'starting',
      createdAt: new Date().toISOString(),
      ...(request.chatType === 'group' ? { chatType: 'group' as const } : {}),
      ...(request.threadId ? { threadId: request.threadId } : {}),
      ...(request.sourceMessageId ? { sourceMessageId: request.sourceMessageId } : {}),
    }
    this.tasks.set(id, task)
    try {
      await this.options.taskStore.upsert(cloneWorkerTask(task))
    } catch {
      this.tasks.delete(id)
      await this.removeWorktree(root, worktreePath)
      throw new WorkerError('task-file', '保存任务记录失败，未启动 Worker。')
    }

    const active = createActiveRun()
    this.active.set(id, active)
    task.status = 'running'
    task.startedAt = new Date().toISOString()
    try {
      await this.persist(task)
    } catch {
      // Keep the in-memory running state; the final state will be persisted later.
    }
    this.tasks.set(id, task)
    if (this.notifier?.notifyStarted) {
      try {
        const cardMessageId = await this.notifier.notifyStarted(cloneWorkerTask(task))
        if (cardMessageId) {
          task.cardMessageId = cardMessageId
          try {
            await this.persist(task)
          } catch {
            // The in-memory card id still lets later notifications update the card.
          }
          this.tasks.set(id, task)
        }
      } catch {
        // Start notification failure must not prevent the worker from running.
      }
    }
    void this.run(task, active)
    return cloneWorkerTask(task)
  }

  async list(chatId?: string, threadId?: string): Promise<WorkerTask[]> {
    await this.initialize()
    const list = [...this.tasks.values()].map(cloneWorkerTask)
    const filtered = list.filter((task) => taskMatches(task, chatId, threadId))
    return filtered.sort(
      (left, right) =>
        right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id),
    )
  }

  async get(
    id: string,
    chatId?: string,
    threadId?: string,
  ): Promise<WorkerTask | undefined> {
    await this.initialize()
    const task = this.tasks.get(id)
    if (!task || !taskMatches(task, chatId, threadId)) return undefined
    return cloneWorkerTask(task)
  }

  async stop(
    id: string,
    chatId?: string,
    threadId?: string,
  ): Promise<WorkerTask | undefined> {
    await this.initialize()
    const task = this.tasks.get(id)
    if (!task || !taskMatches(task, chatId, threadId)) return undefined
    const active = this.active.get(id)
    if (!active) {
      if (task.status === 'starting' || task.status === 'running') {
        task.status = 'stopped'
        task.finishedAt = new Date().toISOString()
        await this.options.taskStore.upsert(cloneWorkerTask(task))
        this.tasks.set(id, cloneWorkerTask(task))
      }
      return cloneWorkerTask(task)
    }

    if (task.status !== 'starting' && task.status !== 'running') {
      return cloneWorkerTask(task)
    }
    active.stopRequested = true
    task.status = 'stopped'
    task.finishedAt = new Date().toISOString()
    this.stopHandle(active)
    this.tasks.set(id, cloneWorkerTask(task))
    await this.options.taskStore.upsert(cloneWorkerTask(task))
    return cloneWorkerTask(task)
  }

  async waitForCompletion(
    id: string,
    chatId?: string,
    threadId?: string,
  ): Promise<WorkerTask | undefined> {
    await this.initialize()
    const task = this.tasks.get(id)
    if (!task || !taskMatches(task, chatId, threadId)) return undefined
    const active = this.active.get(id)
    if (active) await active.done
    return this.get(id, chatId, threadId)
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true
    const ids = [...this.active.keys()]
    await Promise.allSettled(ids.map((id) => this.stop(id)))
    await Promise.allSettled([...this.active.values()].map((active) => active.done))
  }

  setNotifier(notifier: TaskNotifier): void {
    this.notifier = notifier
    void this.notifyNeedsReview().catch(() => undefined)
  }

  get startNotificationManaged(): boolean {
    return typeof this.notifier?.notifyStarted === 'function'
  }

  private async notifyNeedsReview(): Promise<void> {
    const notifier = this.notifier
    if (!notifier) return
    for (const task of this.tasks.values()) {
      if (task.status !== 'needs-review' || task.finalNotifiedStatus === 'needs-review') {
        continue
      }
      task.finalNotifiedStatus = 'needs-review'
      try {
        await this.persist(task)
      } catch {
        // Keep the in-memory notification state even if persistence failed.
      }
      this.tasks.set(task.id, cloneWorkerTask(task))
      try {
        await notifier.notifyFinal(cloneWorkerTask(task))
      } catch {
        // Notification failure never changes or reruns the task.
      }
    }
  }

  private async sendProgress(task: WorkerTask, active: ActiveRun): Promise<void> {
    if (active.stopRequested || task.status !== 'running' || task.progressNotifiedAt) {
      return
    }
    const notifier = this.notifier
    if (!notifier) return
    task.progressNotifiedAt = new Date().toISOString()
    try {
      await this.persist(task)
    } catch {
      // A notification marker failure must not stop the running worker.
    }
    this.tasks.set(task.id, cloneWorkerTask(task))
    if (task.status !== 'running' || active.stopRequested) return
    try {
      await notifier.notifyProgress(cloneWorkerTask(task))
    } catch {
      // Notification failure never changes or reruns the task.
    }
  }

  private async sendFinalNotification(task: WorkerTask): Promise<void> {
    const notifier = this.notifier
    if (!notifier || task.finalNotifiedStatus === task.status) return
    task.finalNotifiedStatus = task.status
    try {
      await this.persist(task)
    } catch {
      // The result remains available in memory and for /result.
    }
    this.tasks.set(task.id, cloneWorkerTask(task))
    try {
      await notifier.notifyFinal(cloneWorkerTask(task))
    } catch {
      // Notification failure never changes or reruns the task.
    }
  }

  private stopHandle(active: ActiveRun): void {
    if (!active.handle) return
    try {
      void Promise.resolve(active.handle.stop()).catch(() => undefined)
    } catch {
      // Process exit settles the task; stopping must not throw asynchronously.
    }
  }

  private async resolveProjectRoot(value: string): Promise<string> {
    if (!value.trim()) {
      throw new WorkerError('invalid-request', '项目路径不能为空。')
    }
    const input = expandProjectPath(value.trim())
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['-C', input, 'rev-parse', '--show-toplevel'],
        {
          timeout: 10_000,
          maxBuffer: 64 * 1024,
          env: { ...sanitizedWorkerEnv(this.baseEnv), GIT_TERMINAL_PROMPT: '0' },
        },
      )
      const root = stdout.trim()
      if (!root) throw new Error('missing git root')
      return path.resolve(root)
    } catch {
      throw new WorkerError(
        'project',
        '无法访问项目路径，或该项目不是 Git 仓库。请提供本机绝对路径或 ~/ 路径。',
      )
    }
  }

  private async resolveHead(root: string): Promise<string> {
    try {
      const { stdout } = await execFileAsync('git', ['-C', root, 'rev-parse', '--verify', 'HEAD'], {
        timeout: 10_000,
        maxBuffer: 64 * 1024,
        env: { ...sanitizedWorkerEnv(this.baseEnv), GIT_TERMINAL_PROMPT: '0' },
      })
      const commit = stdout.trim()
      if (!/^[0-9a-f]{7,64}$/i.test(commit)) throw new Error('invalid head')
      return commit
    } catch {
      throw new WorkerError(
        'project',
        '项目没有可用的 HEAD 提交，无法创建隔离工作区。请先在项目中创建至少一次提交。',
      )
    }
  }

  private async createWorktree(
    root: string,
    baseCommit: string,
  ): Promise<{ id: string; worktreePath: string }> {
    try {
      await mkdir(this.worktreeRoot, { recursive: true, mode: 0o700 })
    } catch {
      throw new WorkerError('worktree', '无法准备 Worker 工作区目录。')
    }

    let id = ''
    let worktreePath = ''
    for (let attempt = 0; attempt < 5; attempt += 1) {
      id = `task-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`
      worktreePath = path.join(this.worktreeRoot, id)
      if (!this.tasks.has(id) && !(await pathExists(worktreePath))) break
      id = ''
    }
    if (!id) {
      throw new WorkerError('worktree', '无法生成唯一任务 ID，请稍后重试。')
    }

    try {
      await execFileAsync(
        'git',
        ['-C', root, 'worktree', 'add', '--detach', worktreePath, baseCommit],
        {
          timeout: 60_000,
          maxBuffer: 1024 * 1024,
          env: { ...sanitizedWorkerEnv(this.baseEnv), GIT_TERMINAL_PROMPT: '0' },
        },
      )
    } catch {
      await this.removeWorktree(root, worktreePath)
      throw new WorkerError(
        'worktree',
        '无法创建隔离工作区，请确认项目是有效的 Git 仓库并且至少有一次提交。',
      )
    }
    return { id, worktreePath }
  }

  private async removeWorktree(root: string, worktreePath: string): Promise<void> {
    try {
      await execFileAsync('git', ['-C', root, 'worktree', 'remove', '--force', worktreePath], {
        timeout: 30_000,
        maxBuffer: 256 * 1024,
        env: { ...sanitizedWorkerEnv(this.baseEnv), GIT_TERMINAL_PROMPT: '0' },
      })
    } catch {
      // The add may have failed before registering the worktree.
    }
    await rm(worktreePath, { recursive: true, force: true }).catch(() => undefined)
  }

  private async persist(task: WorkerTask): Promise<void> {
    await this.options.taskStore.upsert(cloneWorkerTask(task))
  }

  private async run(task: WorkerTask, active: ActiveRun): Promise<void> {
    try {
      if (active.stopRequested) return

      const backend = this.backends.get(task.backend)
      if (!backend) {
        throw new WorkerRunError('backend', `未配置 Worker 后端：${task.backend}。`)
      }
      const spec: WorkerSpec = {
        taskId: task.id,
        chatId: task.chatId,
        projectPath: task.projectPath,
        worktreePath: task.worktreePath,
        instruction: task.instruction,
        backend: task.backend,
      }
      const handle = await backend.start(spec)
      active.handle = handle
      if (active.stopRequested || active.timedOut) this.stopHandle(active)

      active.timeoutTimer = setTimeout(() => {
        active.timedOut = true
        this.stopHandle(active)
      }, this.timeoutMs)
      active.timeoutTimer.unref?.()
      if (this.progressDelayMs > 0) {
        active.progressTimer = setTimeout(() => {
          active.progressTask = this.sendProgress(task, active).catch(() => undefined)
        }, this.progressDelayMs)
        active.progressTimer.unref?.()
      }

      const result = await handle.wait()
      if (active.stopRequested) return
      if (active.timedOut) {
        task.status = 'failed'
        task.error = 'Worker 任务超时，已终止。'
        return
      }
      task.status = 'completed'
      task.result = limitWorkerResult(result.result)
      if (result.workerSessionId) task.workerSessionId = result.workerSessionId
    } catch (error) {
      if (task.status === 'stopped' || active.stopRequested) return
      task.status = 'failed'
      if (active.timedOut) {
        task.error = 'Worker 任务超时，已终止。'
      } else if (error instanceof WorkerRunError) {
        task.error = error.message
      } else {
        task.error = 'Worker 任务执行失败，请检查工作区和 Worker 配置。'
      }
    } finally {
      if (active.timeoutTimer) clearTimeout(active.timeoutTimer)
      if (active.progressTimer) clearTimeout(active.progressTimer)
      if (task.status === 'starting' || task.status === 'running') {
        task.status = 'failed'
        task.error = 'Worker 任务没有正常完成。'
      }
      task.finishedAt ??= new Date().toISOString()
      try {
        await this.persist(task)
      } catch {
        // Keep the in-memory status available for /status and /result.
      }
      const snapshot = cloneWorkerTask(task)
      this.tasks.set(task.id, snapshot)
      await active.progressTask
      await this.sendFinalNotification(task)
      this.active.delete(task.id)
      try {
        await this.options.onComplete?.(snapshot)
      } catch {
        // Completion reporting must not change the task outcome.
      }
      active.resolveDone()
    }
  }
}
