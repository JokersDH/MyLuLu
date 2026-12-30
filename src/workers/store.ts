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
import {
  TICKET_STATUSES,
  type Assignment,
  type Mandate,
  type Ticket,
  type TicketFollowUp,
  type TicketStatus,
  type TicketSubscription,
  type WorkerReport,
} from '../tickets/types.js'
import { toTicket } from '../tickets/views.js'

export { WORKER_TASK_STATUSES, cloneWorkerTask } from './types.js'
export type {
  WorkerBackendName,
  WorkerStatus,
  WorkerTask,
  WorkerTaskStatus,
} from './types.js'

const STATUS_SET = new Set<string>(WORKER_TASK_STATUSES)
const TICKET_STATUS_SET = new Set<string>(TICKET_STATUSES)
const BACKEND_SET = new Set<string>([
  'codex',
  'dsh',
  'computer',
  'computer-dsh',
] satisfies WorkerBackendName[])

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

function parseStringArray(value: unknown): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || !value.every((item) => isNonEmptyString(item))) {
    throw new TypeError('invalid string array')
  }
  return [...value]
}

function parseMandate(value: unknown): Mandate | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('invalid mandate')
  }
  const item = value as Record<string, unknown>
  if (
    !isNonEmptyString(item.requestedBy) ||
    !isNonEmptyString(item.scope) ||
    !isOptionalString(item.sourceMessageId)
  ) {
    throw new TypeError('invalid mandate')
  }
  const mandate: Mandate = {
    requestedBy: item.requestedBy,
    scope: item.scope,
  }
  if (typeof item.sourceMessageId === 'string') mandate.sourceMessageId = item.sourceMessageId
  if (item.userConstraints !== undefined) {
    const constraints = parseStringArray(item.userConstraints)
    if (constraints) mandate.userConstraints = constraints
  }
  return mandate
}

function parseReports(value: unknown): WorkerReport[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new TypeError('invalid reports')
  return value.map((raw) => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new TypeError('invalid report')
    }
    const item = raw as Record<string, unknown>
    if (
      !isNonEmptyString(item.state) ||
      !['progress', 'waiting', 'ready', 'blocked', 'failed', 'dropped'].includes(
        item.state,
      ) ||
      !isNonEmptyString(item.at) ||
      !isOptionalString(item.assignmentId) ||
      !isOptionalString(item.summary) ||
      !isOptionalString(item.question) ||
      !isOptionalString(item.tests)
    ) {
      throw new TypeError('invalid report')
    }
    const report: WorkerReport = {
      state: item.state as WorkerReport['state'],
      at: item.at,
    }
    if (typeof item.assignmentId === 'string') report.assignmentId = item.assignmentId
    if (typeof item.summary === 'string') report.summary = item.summary
    if (typeof item.question === 'string') report.question = item.question
    if (typeof item.tests === 'string') report.tests = item.tests
    const changedPaths = parseStringArray(item.changedPaths)
    if (changedPaths) report.changedPaths = changedPaths
    if (item.commands !== undefined) {
      if (!Array.isArray(item.commands)) throw new TypeError('invalid commands')
      report.commands = item.commands.map((rawCommand) => {
        if (
          typeof rawCommand !== 'object' ||
          rawCommand === null ||
          Array.isArray(rawCommand)
        ) {
          throw new TypeError('invalid command')
        }
        const command = rawCommand as Record<string, unknown>
        if (
          !isNonEmptyString(command.command) ||
          !Array.isArray(command.args) ||
          !command.args.every((arg) => typeof arg === 'string') ||
          (command.exitCode !== null &&
            (typeof command.exitCode !== 'number' || !Number.isInteger(command.exitCode))) ||
          (command.timedOut !== undefined && typeof command.timedOut !== 'boolean') ||
          !isOptionalString(command.stdout)
        ) {
          throw new TypeError('invalid command')
        }
        return {
          command: command.command,
          args: [...command.args],
          exitCode: command.exitCode as number | null,
          ...(typeof command.timedOut === 'boolean' ? { timedOut: command.timedOut } : {}),
          ...(typeof command.stdout === 'string' ? { stdout: command.stdout } : {}),
        }
      })
    }
    return report
  })
}

function parseAssignments(value: unknown): Assignment[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new TypeError('invalid assignments')
  return value.map((raw) => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new TypeError('invalid assignment')
    }
    const item = raw as Record<string, unknown>
    if (
      !isNonEmptyString(item.id) ||
      !isNonEmptyString(item.ticketId) ||
      !isNonEmptyString(item.executor) ||
      (item.status !== 'pending' && item.status !== 'running' && item.status !== 'ended') ||
      !isOptionalString(item.sessionId) ||
      !isOptionalString(item.startedAt) ||
      !isOptionalString(item.endedAt) ||
      !isOptionalString(item.error) ||
      !isOptionalString(item.workDirectory) ||
      (item.backend !== undefined &&
        (typeof item.backend !== 'string' || !BACKEND_SET.has(item.backend))) ||
      (item.accessMode !== undefined &&
        item.accessMode !== 'workspace' &&
        item.accessMode !== 'computer')
    ) {
      throw new TypeError('invalid assignment')
    }
    return {
      id: item.id,
      ticketId: item.ticketId,
      executor: item.executor,
      status: item.status,
      ...(typeof item.sessionId === 'string' ? { sessionId: item.sessionId } : {}),
      ...(typeof item.startedAt === 'string' ? { startedAt: item.startedAt } : {}),
      ...(typeof item.endedAt === 'string' ? { endedAt: item.endedAt } : {}),
      ...(typeof item.error === 'string' ? { error: item.error } : {}),
      ...(typeof item.backend === 'string'
        ? { backend: item.backend as WorkerBackendName }
        : {}),
      ...(typeof item.accessMode === 'string'
        ? { accessMode: item.accessMode as 'workspace' | 'computer' }
        : {}),
      ...(typeof item.workDirectory === 'string'
        ? { workDirectory: item.workDirectory }
        : {}),
    }
  })
}

function parseSubscription(value: unknown): TicketSubscription | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('invalid subscription')
  }
  const item = value as Record<string, unknown>
  if (
    typeof item.active !== 'boolean' ||
    !isNonEmptyString(item.source) ||
    !isNonEmptyString(item.chatId) ||
    !isNonEmptyString(item.createdAt) ||
    !isOptionalString(item.threadId) ||
    !isOptionalString(item.sourceMessageId) ||
    (item.chatType !== undefined && item.chatType !== 'group')
  ) {
    throw new TypeError('invalid subscription')
  }
  return {
    active: item.active,
    source: item.source,
    chatId: item.chatId,
    createdAt: item.createdAt,
    ...(item.chatType === 'group' ? { chatType: 'group' as const } : {}),
    ...(typeof item.threadId === 'string' ? { threadId: item.threadId } : {}),
    ...(typeof item.sourceMessageId === 'string'
      ? { sourceMessageId: item.sourceMessageId }
      : {}),
  }
}

function parseFollowUps(value: unknown): TicketFollowUp[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new TypeError('invalid followUps')
  return value.map((raw) => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new TypeError('invalid followUp')
    }
    const item = raw as Record<string, unknown>
    if (
      !isNonEmptyString(item.text) ||
      !isNonEmptyString(item.at) ||
      !isOptionalString(item.messageId) ||
      !['pending', 'delivered', 'queued', 'handled'].includes(String(item.delivery))
    ) {
      throw new TypeError('invalid followUp')
    }
    return {
      text: item.text,
      at: item.at,
      delivery: item.delivery as TicketFollowUp['delivery'],
      ...(typeof item.messageId === 'string' ? { messageId: item.messageId } : {}),
    }
  })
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

  let accessMode: 'workspace' | 'computer' = task.accessMode === 'computer' || backend === 'computer' ? 'computer' : 'workspace'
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
  try {
    if (task.accessMode !== undefined && task.accessMode !== 'workspace' && task.accessMode !== 'computer') {
      return undefined
    }
    if (task.ticketId !== undefined && !isNonEmptyString(task.ticketId)) return undefined
    if (task.source !== undefined && !isNonEmptyString(task.source)) return undefined
    if (task.workDirectory !== undefined && !isNonEmptyString(task.workDirectory)) return undefined
    if (task.updatedAt !== undefined && !isNonEmptyString(task.updatedAt)) return undefined
    if (task.assignmentId !== undefined && !isNonEmptyString(task.assignmentId)) return undefined
    if (task.stopReason !== undefined && !isNonEmptyString(task.stopReason)) return undefined
    if (
      task.computerMode !== undefined &&
      task.computerMode !== 'ops' &&
      task.computerMode !== 'dsh'
    ) {
      return undefined
    }
    const workDirectory =
      typeof task.workDirectory === 'string' ? task.workDirectory : (task.worktreePath as string)
    normalized.ticketId = typeof task.ticketId === 'string' ? task.ticketId : task.id
    normalized.source = typeof task.source === 'string' ? task.source : 'feishu'
    normalized.accessMode = accessMode
    if (backend === 'computer-dsh') normalized.computerMode = 'dsh'
    else if (backend === 'computer') {
      normalized.computerMode =
        task.computerMode === 'dsh' || task.computerMode === 'ops'
          ? task.computerMode
          : 'ops'
    }
    normalized.workDirectory = workDirectory
    normalized.updatedAt =
      typeof task.updatedAt === 'string'
        ? task.updatedAt
        : typeof task.finishedAt === 'string'
          ? task.finishedAt
          : typeof task.startedAt === 'string'
            ? task.startedAt
            : task.createdAt
    const mandate = parseMandate(task.mandate)
    normalized.mandate = mandate ?? {
      requestedBy: task.chatId,
      ...(typeof task.sourceMessageId === 'string'
        ? { sourceMessageId: task.sourceMessageId }
        : {}),
      scope: `${accessMode}:${workDirectory}`,
    }
    const assignments = parseAssignments(task.assignments)
    if (assignments) normalized.assignments = assignments
    const reports = parseReports(task.reports)
    if (reports) normalized.reports = reports
    const lastReport = task.lastReport
    if (lastReport !== undefined) {
      const parsed = parseReports([lastReport])
      if (parsed?.[0]) normalized.lastReport = parsed[0]
    }
    const subscription = parseSubscription(task.subscription)
    if (subscription) normalized.subscription = subscription
    const followUps = parseFollowUps(task.followUps)
    if (followUps) normalized.followUps = followUps
    const changedPaths = parseStringArray(task.changedPaths)
    if (changedPaths) normalized.changedPaths = changedPaths
    if (typeof task.assignmentId === 'string') normalized.assignmentId = task.assignmentId
    if (typeof task.stopReason === 'string') normalized.stopReason = task.stopReason
    if (task.executionInstruction !== undefined) {
      if (!isNonEmptyString(task.executionInstruction)) return undefined
      normalized.executionInstruction = task.executionInstruction
    }
    if (task.operations !== undefined) {
      if (!Array.isArray(task.operations)) return undefined
      normalized.operations = task.operations.map((raw) => {
        if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
          throw new TypeError('invalid operation')
        }
        const operation = raw as Record<string, unknown>
        if (typeof operation.op !== 'string') throw new TypeError('invalid operation')
        return { ...operation } as unknown as NonNullable<WorkerTask['operations']>[number]
      })
    }
  } catch {
    return undefined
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

  async listTickets(
    chatId?: string,
    threadId?: string,
  ): Promise<Ticket[]> {
    const tasks = await this.list()
    return tasks
      .filter((task) => taskMatches(task, chatId, threadId))
      .map(toTicket)
  }

  async getTicket(
    id: string,
    chatId?: string,
    threadId?: string,
  ): Promise<Ticket | undefined> {
    const task = await this.get(id)
    if (!task || !taskMatches(task, chatId, threadId)) return undefined
    return toTicket(task)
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
        if (
          task.status !== 'starting' &&
          task.status !== 'running' &&
          task.status !== 'queued' &&
          task.status !== 'waiting'
        ) {
          continue
        }
        const now = new Date().toISOString()
        const error = 'MyLuLu 重启时该任务尚未完成，请检查对应工作区。'
        const assignments = (task.assignments ?? []).map((assignment) =>
          assignment.status === 'running' || assignment.status === 'pending'
            ? {
                ...assignment,
                status: 'ended' as const,
                endedAt: now,
                error,
              }
            : assignment,
        )
        const blockedReport: WorkerReport = {
          state: 'blocked',
          ...(task.assignmentId ? { assignmentId: task.assignmentId } : {}),
          summary: 'MyLuLu 重启时该 Ticket 尚未完成，未自动重跑。',
          at: now,
        }
        const reports = [...(task.reports ?? []), blockedReport]
        next.set(id, {
          ...task,
          status: 'needs-review',
          finishedAt: now,
          updatedAt: now,
          error,
          ...(assignments.length > 0 ? { assignments } : {}),
          reports,
          lastReport: blockedReport,
          subscription: {
            active: false,
            source: task.source ?? 'feishu',
            chatId: task.chatId,
            ...(task.chatType ? { chatType: task.chatType } : {}),
            ...(task.threadId ? { threadId: task.threadId } : {}),
            ...(task.sourceMessageId ? { sourceMessageId: task.sourceMessageId } : {}),
            createdAt: task.subscription?.createdAt ?? task.createdAt,
          },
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

/**
 * Backward-compatible TicketStore facade. Data still lives in tasks.json so
 * existing commands, backups and recovery tools keep working.
 */
export class TicketStore {
  constructor(private readonly tasks: TaskStore) {}

  initialize(): Promise<void> {
    return this.tasks.initialize()
  }

  list(chatId?: string, threadId?: string): Promise<Ticket[]> {
    return this.tasks.listTickets(chatId, threadId)
  }

  get(id: string, chatId?: string, threadId?: string): Promise<Ticket | undefined> {
    return this.tasks.getTicket(id, chatId, threadId)
  }

  upsert(task: WorkerTask): Promise<void> {
    return this.tasks.upsert(task)
  }

  markRunningAsNeedsReview(): Promise<void> {
    return this.tasks.markRunningAsNeedsReview()
  }
}
