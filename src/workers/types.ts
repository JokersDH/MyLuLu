export const WORKER_TASK_STATUSES = [
  'starting',
  'running',
  'completed',
  'failed',
  'stopped',
  'needs-review',
] as const

export type WorkerTaskStatus = (typeof WORKER_TASK_STATUSES)[number]
export type WorkerStatus = WorkerTaskStatus
export type WorkerBackendName = 'codex' | 'dsh'

export interface WorkerTask {
  id: string
  chatId: string
  projectPath: string
  worktreePath: string
  instruction: string
  backend: WorkerBackendName
  workerSessionId?: string
  baseCommit?: string
  status: WorkerStatus
  createdAt: string
  startedAt?: string
  finishedAt?: string
  result?: string
  error?: string
  progressNotifiedAt?: string
  finalNotifiedStatus?: WorkerStatus
  cardMessageId?: string
  chatType?: 'group'
  threadId?: string
  sourceMessageId?: string
}

export interface WorkerSpec {
  taskId: string
  chatId: string
  projectPath: string
  worktreePath: string
  instruction: string
  backend: WorkerBackendName
}

export interface WorkerResult {
  result: string
  workerSessionId?: string
  baseCommit?: string
}

export interface WorkerHandle {
  pid?: number
  wait(): Promise<WorkerResult>
  stop(): Promise<void> | void
}

export interface WorkerBackend {
  readonly name: WorkerBackendName
  start(spec: WorkerSpec): Promise<WorkerHandle>
}

export interface WorkerRequest {
  projectPath: string
  instruction: string
  chatId: string
  backend?: WorkerBackendName
  chatType?: 'group'
  threadId?: string
  sourceMessageId?: string
}

export interface WorkerManager {
  start(request: WorkerRequest): Promise<WorkerTask>
  list(chatId?: string, threadId?: string): Promise<WorkerTask[]>
  get(id: string, chatId?: string, threadId?: string): Promise<WorkerTask | undefined>
  stop(id: string, chatId?: string, threadId?: string): Promise<WorkerTask | undefined>
  waitForCompletion?(
    id: string,
    chatId?: string,
    threadId?: string,
  ): Promise<WorkerTask | undefined>
  readonly startNotificationManaged?: boolean
}

export interface TaskNotifier {
  notifyStarted?(task: WorkerTask): Promise<string | undefined>
  notifyProgress(task: WorkerTask): Promise<void>
  notifyFinal(task: WorkerTask): Promise<void>
}

export type WorkerErrorKind =
  | 'invalid-request'
  | 'project'
  | 'worktree'
  | 'task-file'
  | 'lifecycle'

export class WorkerError extends Error {
  readonly kind: WorkerErrorKind

  constructor(kind: WorkerErrorKind, message: string) {
    super(message)
    this.name = 'WorkerError'
    this.kind = kind
  }
}

export class WorkerRunError extends Error {
  readonly kind: string

  constructor(kind: string, message: string) {
    super(message)
    this.name = 'WorkerRunError'
    this.kind = kind
  }
}

export const MAX_WORKER_RESULT_CHARS = 12_000

export function cloneWorkerTask(task: WorkerTask): WorkerTask {
  return { ...task }
}

export function limitWorkerResult(text: string): string {
  const characters = Array.from(text.trim())
  if (characters.length <= MAX_WORKER_RESULT_CHARS) return characters.join('')
  return `${characters.slice(0, MAX_WORKER_RESULT_CHARS).join('')}\n…（结果过长，已截断）`
}
