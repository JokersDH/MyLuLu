import type { WorkerBackendName } from '../workers/types.js'

export type ScheduleKind = 'once' | 'daily'
export type ScheduleBackend = WorkerBackendName
export type ScheduleStatus = 'active' | 'running' | 'completed' | 'failed' | 'missed' | 'paused'
export type ScheduleLastStatus = 'running' | 'completed' | 'failed' | 'skipped'

export interface ScheduleReplyTarget {
  chatType?: 'group'
  threadId?: string
  sourceMessageId?: string
}

export type ScheduleSendText = (
  chatId: string,
  text: string,
  target?: ScheduleReplyTarget,
  context?: { scheduleId?: string; trigger?: string },
) => Promise<void>

export interface ScheduleRecord {
  id: string
  chatId: string
  kind: ScheduleKind
  backend: ScheduleBackend
  instruction: string
  projectPath?: string
  timezone: string
  runAt?: string
  dailyTime?: string
  nextRunAt?: string
  status: ScheduleStatus
  catchUp: boolean
  createdAt: string
  updatedAt: string
  lastTriggerKey?: string
  lastScheduledFor?: string
  lastStartedAt?: string
  lastFinishedAt?: string
  lastStatus?: ScheduleLastStatus
  lastResult?: string
  lastError?: string
  chatType?: 'group'
  threadId?: string
  sourceMessageId?: string
}

export type ScheduleTiming =
  | { kind: 'once'; localDate: string; localTime: string }
  | { kind: 'daily'; localTime: string }

export interface ScheduleCreateRequest {
  chatId: string
  backend: ScheduleBackend
  projectPath?: string
  timezone: string
  catchUp: boolean
  timing: ScheduleTiming
  instruction: string
  chatType?: 'group'
  threadId?: string
  sourceMessageId?: string
}

export interface ScheduleExecutionResult {
  status: 'completed' | 'failed'
  result?: string
  error?: string
  alreadySent: boolean
}

export type ScheduleExecutor = (
  schedule: ScheduleRecord,
  sendText: ScheduleSendText,
) => Promise<ScheduleExecutionResult>

export interface ScheduleManager {
  create(request: ScheduleCreateRequest): Promise<ScheduleRecord>
  list(chatId?: string, threadId?: string): Promise<ScheduleRecord[]>
  remove(id: string, chatId?: string, threadId?: string): Promise<boolean>
}

export class ScheduleError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ScheduleError'
  }
}
