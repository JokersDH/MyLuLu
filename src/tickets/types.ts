export const TICKET_STATUSES = [
  'queued',
  'running',
  'waiting',
  'blocked',
  'completed',
  'failed',
  'stopped',
  'needs-review',
] as const

export type TicketStatus = (typeof TICKET_STATUSES)[number]
export type TicketAccessMode = 'workspace' | 'computer'
export type TicketExecutor = 'dsh' | 'codex' | 'computer' | 'computer-dsh'
export type ComputerExecutionMode = 'ops' | 'dsh'

export interface Mandate {
  requestedBy: string
  sourceMessageId?: string
  scope: string
  userConstraints?: string[]
}

export interface Assignment {
  id: string
  ticketId: string
  executor: string
  sessionId?: string
  status: 'pending' | 'running' | 'ended'
  startedAt?: string
  endedAt?: string
  error?: string
  backend?: TicketExecutor
  accessMode?: TicketAccessMode
  workDirectory?: string
}

export interface WorkerReport {
  state: 'progress' | 'waiting' | 'ready' | 'blocked' | 'failed' | 'dropped'
  assignmentId?: string
  summary?: string
  question?: string
  tests?: string
  changedPaths?: string[]
  commands?: Array<{
    command: string
    args: string[]
    exitCode: number | null
    timedOut?: boolean
    stdout?: string
  }>
  at: string
}

export interface TicketSubscription {
  active: boolean
  source: string
  chatId: string
  chatType?: 'group'
  threadId?: string
  sourceMessageId?: string
  createdAt: string
}

export interface TicketFollowUp {
  messageId?: string
  text: string
  at: string
  delivery: 'pending' | 'delivered' | 'queued' | 'handled'
}

/**
 * Canonical Ticket view. The compatibility WorkerTask in workers/types.ts
 * stores these fields in tasks.json so existing commands and data stay valid.
 */
export interface Ticket {
  id: string
  source: string
  chatId: string
  threadId?: string
  sourceMessageId?: string
  instruction: string
  projectPath?: string
  workDirectory: string
  accessMode: TicketAccessMode
  backend: TicketExecutor
  computerMode?: ComputerExecutionMode
  status: TicketStatus
  assignmentId?: string
  mandate: Mandate
  lastReport?: WorkerReport
  assignments: Assignment[]
  reports: WorkerReport[]
  subscription?: TicketSubscription
  followUps?: TicketFollowUp[]
  createdAt: string
  updatedAt: string
  stopReason?: string
}
