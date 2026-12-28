import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

import {
  WORKER_TASK_STATUSES,
  type WorkerBackendName,
  type WorkerStatus,
  type WorkerTask,
  type WorkerTaskStatus,
} from './types.js'

export { WORKER_TASK_STATUSES, cloneWorkerTask } from './types.js'
export type {
  WorkerBackendName,
  WorkerStatus,
  WorkerTask,
  WorkerTaskStatus,
} from './types.js'

const STATUS_SET = new Set<string>(WORKER_TASK_STATUSES)
const BACKEND_SET = new Set<string>(['codex', 'dsh'] satisfies WorkerBackendName[])

export class TaskFileError extends Error {
  readonly filePath: string

  constructor(filePath: string) {
    super(
      `任务文件损坏：${filePath}。原文件未修改；请先备份并移走该文件后重启。`,
    )
    this.name = 'TaskFileError'
    this.filePath = filePath
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || isNonEmptyString(value)
}

function parseWorkerTask(value: unknown): WorkerTask | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const task = value as Record<string, unknown>
  if (
    !isNonEmptyString(task.id) ||
    !isNonEmptyString(task.chatId) ||
    !isNonEmptyString(task.projectPath) ||
    !isNonEmptyString(task.worktreePath) ||
    !isNonEmptyString(task.instruction) ||
    typeof task.status !== 'string' ||
    !STATUS_SET.has(task.status) ||
    !isNonEmptyString(task.createdAt) ||
    !isOptionalString(task.startedAt) ||
    !isOptionalString(task.finishedAt) ||
    !isOptionalString(task.result) ||
    !isOptionalString(task.error) ||
    !isOptionalString(task.workerSessionId) ||
    !isOptionalString(task.baseCommit) ||
    !isOptionalString(task.progressNotifiedAt) ||
    !isOptionalString(task.finalNotifiedStatus) ||
    !isOptionalString(task.cardMessageId) ||
    !isOptionalString(task.threadId) ||
    !isOptionalString(task.sourceMessageId)
  ) {
    return undefined
  }

  const backend = task.backend === undefined ? 'codex' : task.backend
  if (typeof backend !== 'string' || !BACKEND_SET.has(backend)) return undefined
  if (
    task.finalNotifiedStatus !== undefined &&
    (typeof task.finalNotifiedStatus !== 'string' ||
      !STATUS_SET.has(task.finalNotifiedStatus))
  ) {
    return undefined
  }

  const normalized: WorkerTask = {
    id: task.id,
    chatId: task.chatId,
    projectPath: task.projectPath,
    worktreePath: task.worktreePath,
    instruction: task.instruction,
    backend: backend as WorkerBackendName,
    status: task.status as WorkerTaskStatus,
    createdAt: task.createdAt,
  }
  if (typeof task.workerSessionId === 'string') normalized.workerSessionId = task.workerSessionId
  if (typeof task.baseCommit === 'string') normalized.baseCommit = task.baseCommit
  if (typeof task.startedAt === 'string') normalized.startedAt = task.startedAt
  if (typeof task.finishedAt === 'string') normalized.finishedAt = task.finishedAt
  if (typeof task.result === 'string') normalized.result = task.result
  if (typeof task.error === 'string') normalized.error = task.error
  if (typeof task.progressNotifiedAt === 'string') {
    normalized.progressNotifiedAt = task.progressNotifiedAt
  }
  if (typeof task.finalNotifiedStatus === 'string') {
    normalized.finalNotifiedStatus = task.finalNotifiedStatus as WorkerStatus
  }
  if (typeof task.cardMessageId === 'string') normalized.cardMessageId = task.cardMessageId
  if (task.chatType !== undefined && task.chatType !== 'group') return undefined
  if (task.chatType === 'group') normalized.chatType = 'group'
  if (typeof task.threadId === 'string') normalized.threadId = task.threadId
  if (typeof task.sourceMessageId === 'string') normalized.sourceMessageId = task.sourceMessageId
  return normalized
}

export class TaskStore {
  private tasks: Map<string, WorkerTask> | undefined
  private queue: Promise<void> = Promise.resolve()

  constructor(private readonly filePath: string) {}

  async initialize(): Promise<void> {
    await this.load()
  }

  async list(): Promise<WorkerTask[]> {
    const tasks = [...(await this.load()).values()].map((task) => ({ ...task }))
    return tasks.sort(
      (left, right) =>
        right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id),
    )
  }

  async get(id: string): Promise<WorkerTask | undefined> {
    const task = (await this.load()).get(id)
    return task ? { ...task } : undefined
  }

  async upsert(task: WorkerTask): Promise<void> {
    const snapshot = parseWorkerTask(task)
    if (!snapshot) throw new TypeError('任务记录结构无效。')
    await this.enqueue(async () => {
      const current = await this.load()
      const next = new Map(current)
      next.set(snapshot.id, snapshot)
      await this.persist(next)
      this.tasks = next
    })
  }

  async markRunningAsNeedsReview(): Promise<void> {
    await this.enqueue(async () => {
      const current = await this.load()
      const next = new Map(current)
      let changed = false
      for (const [id, task] of next) {
        if (task.status !== 'starting' && task.status !== 'running') continue
        next.set(id, {
          ...task,
          status: 'needs-review',
          finishedAt: new Date().toISOString(),
          error: 'MyLuLu 重启时该任务尚未完成，请检查对应工作区。',
        })
        changed = true
      }
      if (!changed) return
      await this.persist(next)
      this.tasks = next
    })
  }

  private async enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation, operation)
    this.queue = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  private async load(): Promise<Map<string, WorkerTask>> {
    if (this.tasks) return this.tasks

    let text: string
    try {
      text = await readFile(this.filePath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.tasks = new Map()
        return this.tasks
      }
      throw error
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new TaskFileError(this.filePath)
    }
    if (!Array.isArray(parsed)) throw new TaskFileError(this.filePath)

    const tasks = new Map<string, WorkerTask>()
    for (const item of parsed) {
      const task = parseWorkerTask(item)
      if (!task || tasks.has(task.id)) throw new TaskFileError(this.filePath)
      tasks.set(task.id, task)
    }
    this.tasks = tasks
    return tasks
  }

  private async persist(tasks: Map<string, WorkerTask>): Promise<void> {
    const directory = path.dirname(this.filePath)
    const temporary = path.join(
      directory,
      `.${path.basename(this.filePath)}.${process.pid}.${randomUUID()}.tmp`,
    )
    await mkdir(directory, { recursive: true, mode: 0o700 })
    try {
      await writeFile(
        temporary,
        `${JSON.stringify([...tasks.values()], null, 2)}\n`,
        { encoding: 'utf8', mode: 0o600, flag: 'wx' },
      )
      await rename(temporary, this.filePath)
    } catch (error) {
      await rm(temporary, { force: true })
      throw error
    }
  }
}
