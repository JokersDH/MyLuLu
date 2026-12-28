import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

import type {
  ScheduleBackend,
  ScheduleKind,
  ScheduleLastStatus,
  ScheduleRecord,
  ScheduleStatus,
} from './types.js'

const STATUSES = new Set<string>(['active', 'running', 'completed', 'failed', 'missed', 'paused'])
const LAST_STATUSES = new Set<string>(['running', 'completed', 'failed', 'skipped'])
const KINDS = new Set<string>(['once', 'daily'])
const BACKENDS = new Set<string>(['dsh', 'codex'])

export class ScheduleFileError extends Error {
  readonly filePath: string

  constructor(filePath: string) {
    super(
      `计划文件损坏：${filePath}。原文件未修改；请先备份并移走该文件后重启。`,
    )
    this.name = 'ScheduleFileError'
    this.filePath = filePath
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || isNonEmptyString(value)
}

function parseSchedule(value: unknown): ScheduleRecord | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const item = value as Record<string, unknown>
  if (
    !isNonEmptyString(item.id) ||
    !isNonEmptyString(item.chatId) ||
    typeof item.kind !== 'string' ||
    !KINDS.has(item.kind) ||
    typeof item.backend !== 'string' ||
    !BACKENDS.has(item.backend) ||
    !isNonEmptyString(item.instruction) ||
    !isNonEmptyString(item.timezone) ||
    typeof item.status !== 'string' ||
    !STATUSES.has(item.status) ||
    typeof item.catchUp !== 'boolean' ||
    !isNonEmptyString(item.createdAt) ||
    !isNonEmptyString(item.updatedAt) ||
    !isOptionalString(item.projectPath) ||
    !isOptionalString(item.runAt) ||
    !isOptionalString(item.dailyTime) ||
    !isOptionalString(item.nextRunAt) ||
    !isOptionalString(item.lastTriggerKey) ||
    !isOptionalString(item.lastScheduledFor) ||
    !isOptionalString(item.lastStartedAt) ||
    !isOptionalString(item.lastFinishedAt) ||
    !isOptionalString(item.lastResult) ||
    !isOptionalString(item.lastError) ||
    !isOptionalString(item.threadId) ||
    !isOptionalString(item.sourceMessageId)
  ) {
    return undefined
  }
  if (item.chatType !== undefined && item.chatType !== 'group') return undefined
  if (
    item.lastStatus !== undefined &&
    (typeof item.lastStatus !== 'string' || !LAST_STATUSES.has(item.lastStatus))
  ) {
    return undefined
  }
  const record: ScheduleRecord = {
    id: item.id,
    chatId: item.chatId,
    kind: item.kind as ScheduleKind,
    backend: item.backend as ScheduleBackend,
    instruction: item.instruction,
    timezone: item.timezone,
    status: item.status as ScheduleStatus,
    catchUp: item.catchUp,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  }
  if (typeof item.projectPath === 'string') record.projectPath = item.projectPath
  if (typeof item.runAt === 'string') record.runAt = item.runAt
  if (typeof item.dailyTime === 'string') record.dailyTime = item.dailyTime
  if (typeof item.nextRunAt === 'string') record.nextRunAt = item.nextRunAt
  if (typeof item.lastTriggerKey === 'string') record.lastTriggerKey = item.lastTriggerKey
  if (typeof item.lastScheduledFor === 'string') {
    record.lastScheduledFor = item.lastScheduledFor
  }
  if (typeof item.lastStartedAt === 'string') record.lastStartedAt = item.lastStartedAt
  if (typeof item.lastFinishedAt === 'string') record.lastFinishedAt = item.lastFinishedAt
  if (typeof item.lastStatus === 'string') {
    record.lastStatus = item.lastStatus as ScheduleLastStatus
  }
  if (typeof item.lastResult === 'string') record.lastResult = item.lastResult
  if (typeof item.lastError === 'string') record.lastError = item.lastError
  if (item.chatType === 'group') record.chatType = 'group'
  if (typeof item.threadId === 'string') record.threadId = item.threadId
  if (typeof item.sourceMessageId === 'string') record.sourceMessageId = item.sourceMessageId
  return record
}

export class ScheduleStore {
  private records: Map<string, ScheduleRecord> | undefined
  private queue: Promise<void> = Promise.resolve()

  constructor(private readonly filePath: string) {}

  async initialize(): Promise<void> {
    await this.load()
  }

  async list(): Promise<ScheduleRecord[]> {
    return [...(await this.load()).values()].map((record) => ({ ...record }))
  }

  async get(id: string): Promise<ScheduleRecord | undefined> {
    const record = (await this.load()).get(id)
    return record ? { ...record } : undefined
  }

  async upsert(record: ScheduleRecord): Promise<void> {
    const normalized = parseSchedule(record)
    if (!normalized) throw new TypeError('计划记录结构无效。')
    await this.enqueue(async () => {
      const current = await this.load()
      const next = new Map(current)
      next.set(normalized.id, normalized)
      await this.persist(next)
      this.records = next
    })
  }

  async remove(id: string): Promise<boolean> {
    return this.enqueue(async () => {
      const current = await this.load()
      if (!current.has(id)) return false
      const next = new Map(current)
      next.delete(id)
      await this.persist(next)
      this.records = next
      return true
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

  private async load(): Promise<Map<string, ScheduleRecord>> {
    if (this.records) return this.records
    let text: string
    try {
      text = await readFile(this.filePath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.records = new Map()
        return this.records
      }
      throw error
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new ScheduleFileError(this.filePath)
    }
    if (!Array.isArray(parsed)) throw new ScheduleFileError(this.filePath)
    const records = new Map<string, ScheduleRecord>()
    for (const item of parsed) {
      const record = parseSchedule(item)
      if (!record || records.has(record.id)) throw new ScheduleFileError(this.filePath)
      records.set(record.id, record)
    }
    this.records = records
    return records
  }

  private async persist(records: Map<string, ScheduleRecord>): Promise<void> {
    const directory = path.dirname(this.filePath)
    const temporary = path.join(
      directory,
      `.${path.basename(this.filePath)}.${process.pid}.${randomUUID()}.tmp`,
    )
    await mkdir(directory, { recursive: true, mode: 0o700 })
    try {
      await writeFile(
        temporary,
        `${JSON.stringify([...records.values()], null, 2)}\n`,
        { encoding: 'utf8', mode: 0o600, flag: 'wx' },
      )
      await rename(temporary, this.filePath)
    } catch (error) {
      await rm(temporary, { force: true })
      throw error
    }
  }
}
