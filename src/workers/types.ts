import type {
  Assignment,
  Mandate,
  Ticket,
  TicketAccessMode,
  TicketFollowUp,
  TicketSubscription,
  WorkerReport,
} from '../tickets/types.js'

export const WORKER_TASK_STATUSES = [
  'queued',
  'starting',
  'running',
  'waiting',
  'blocked',
  'completed',
  'failed',
  'stopped',
  'needs-review',
] as const

export type WorkerTaskStatus = (typeof WORKER_TASK_STATUSES)[number]
export type WorkerStatus = WorkerTaskStatus
export type WorkerBackendName = 'codex' | 'dsh' | 'computer' | 'computer-dsh'
export type ComputerExecutionMode = 'ops' | 'dsh'
export type ComputerModeSelection = ComputerExecutionMode | 'auto'

export type ComputerOperation =
  | { op: 'list'; path?: string; recursive?: boolean; maxEntries?: number }
  | { op: 'read'; path: string; maxBytes?: number }
  | {
      op: 'write'
      path: string
      content: string
      append?: boolean
      createDirectories?: boolean
    }
  | {
      op: 'command'
      command: string
      args?: string[]
      cwd?: string
      timeoutMs?: number
    }

export interface WorkerTask {
  id: string
  chatId: string
  projectPath: string
  worktreePath: string
  instruction: string
  backend: WorkerBackendName
  computerMode?: ComputerExecutionMode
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
  /** Canonical Ticket fields, optional for compatibility with old records. */
  ticketId?: string
  source?: string
  accessMode?: TicketAccessMode
  workDirectory?: string
  updatedAt?: string
  assignmentId?: string
  assignments?: Assignment[]
  mandate?: Mandate
  lastReport?: WorkerReport
  reports?: WorkerReport[]
  subscription?: TicketSubscription
  followUps?: TicketFollowUp[]
  changedPaths?: string[]
  stopReason?: string
  operations?: ComputerOperation[]
  /** Instruction for the current Assignment when it intentionally differs. */
  executionInstruction?: string
}

export interface WorkerSpec {
  taskId: string
  chatId: string
  projectPath: string
  /** Compatibility alias. Workspace uses the worktree, Computer uses the cwd. */
  worktreePath: string
  workDirectory: string
  accessMode: TicketAccessMode
  instruction: string
  backend: WorkerBackendName
  computerMode?: ComputerExecutionMode
  threadId?: string
  sourceMessageId?: string
  operations?: ComputerOperation[]
  timeoutMs?: number
  workerSessionId?: string
  onSessionId?: (sessionId: string) => void | Promise<void>
}

export interface WorkerResult {
  result: string
  workerSessionId?: string
  baseCommit?: string
  workDirectory?: string
  changedPaths?: string[]
  commands?: Array<{
    command: string
    args: string[]
    exitCode: number | null
    timedOut?: boolean
    stdout?: string
  }>
  report?: Partial<WorkerReport>
}

export interface WorkerHandle {
  pid?: number
  wait(): Promise<WorkerResult>
  stop(): Promise<void> | void
  /** Executors that support interactive follow-up may implement this. */
  sendFollowUp?(text: string): Promise<void> | void
  /** True once the current executor handle can no longer accept follow-ups. */
  isDone?(): boolean
}

export interface WorkerBackend {
  readonly name: WorkerBackendName
  start(spec: WorkerSpec): Promise<WorkerHandle>
}

export interface WorkerRequest {
  /** Kept required for compatibility; Computer callers pass the target or ''. */
  projectPath: string
  instruction: string
  chatId: string
  backend?: WorkerBackendName
  computerMode?: ComputerModeSelection
  operations?: ComputerOperation[]
  workerSessionId?: string
  chatType?: 'group'
  threadId?: string
  sourceMessageId?: string
  accessMode?: TicketAccessMode
  workDirectory?: string
  requestedBy?: string
  userConstraints?: string[]
  ticketId?: string
  timeoutMs?: number
}

export interface FollowUpRequest {
  text: string
  chatId: string
  threadId?: string
  messageId?: string
}

export interface FollowUpOutcome {
  ok: boolean
  handled: boolean
  delivered?: 'executor' | 'queued'
  ticket?: WorkerTask
  error?: string
  ended?: boolean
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
  getTicket?(id: string, chatId?: string, threadId?: string): Promise<Ticket | undefined>
  listTickets?(chatId?: string, threadId?: string): Promise<Ticket[]>
  retryTicket?(
    id: string,
    options?: {
      chatId?: string
      threadId?: string
      backend?: WorkerBackendName
      computerMode?: ComputerModeSelection
      operations?: ComputerOperation[]
      instruction?: string
      sourceMessageId?: string
    },
  ): Promise<WorkerTask | undefined>
  followUp?(
    id: string,
    input: FollowUpRequest,
  ): Promise<FollowUpOutcome>
  recordReport?(
    id: string,
    report: WorkerReport,
    options?: { status?: WorkerStatus; chatId?: string; threadId?: string },
  ): Promise<WorkerTask | undefined>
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
  | 'computer'
  | 'access'
  | 'conflict'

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
