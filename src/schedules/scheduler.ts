import { randomBytes } from 'node:crypto'

import type { ChannelLogger } from '../channels/feishu.js'
import { ScheduleStore } from './store.js'
import {
  defaultTimeZone,
  formatZoned,
  isValidTime,
  nextDailyAfter,
  validateTimeZone,
  zonedDateTimeToUtc,
} from './time.js'
import {
  ScheduleError,
  type ScheduleCreateRequest,
  type ScheduleExecutionResult,
  type ScheduleExecutor,
  type ScheduleManager,
  type ScheduleRecord,
  type ScheduleSendText,
} from './types.js'

export interface SchedulerOptions {
  store: ScheduleStore
  executor: ScheduleExecutor
  defaultTimezone?: string
  tickMs?: number
  catchUpGraceMs?: number
  now?: () => Date
  logger?: ChannelLogger
}

function cloneRecord(record: ScheduleRecord): ScheduleRecord {
  return { ...record }
}

function recordMatchesScope(
  record: ScheduleRecord,
  chatId?: string,
  threadId?: string,
): boolean {
  if (chatId === undefined) return true
  return record.chatId === chatId && (record.threadId ?? undefined) === (threadId ?? undefined)
}

function limitRecordText(text: string, limit: number): string {
  const characters = Array.from(text.trim())
  if (characters.length <= limit) return characters.join('')
  return `${characters.slice(0, limit).join('')}…`
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name || 'Error' : typeof error
}

export class Scheduler implements ScheduleManager {
  private readonly records = new Map<string, ScheduleRecord>()
  private readonly tickMs: number
  private readonly catchUpGraceMs: number
  private readonly now: () => Date
  private readonly defaultTimezone: string
  private readonly executor: ScheduleExecutor
  private readonly logger: ChannelLogger | undefined
  private loaded = false
  private started = false
  private sendText: ScheduleSendText | undefined
  private interval: NodeJS.Timeout | undefined
  private tickPromise: Promise<void> | undefined
  private readonly inFlight = new Set<Promise<void>>()

  constructor(private readonly options: SchedulerOptions) {
    this.tickMs = options.tickMs ?? 60_000
    this.catchUpGraceMs = options.catchUpGraceMs ?? 2 * 60_000
    this.now = options.now ?? (() => new Date())
    this.defaultTimezone = options.defaultTimezone ?? defaultTimeZone()
    this.executor = options.executor
    this.logger = options.logger
    if (!Number.isFinite(this.tickMs) || this.tickMs <= 0) {
      throw new RangeError('tickMs must be a positive finite number')
    }
    if (!Number.isFinite(this.catchUpGraceMs) || this.catchUpGraceMs < 0) {
      throw new RangeError('catchUpGraceMs must be a non-negative finite number')
    }
  }

  async start(sendText: ScheduleSendText): Promise<void> {
    if (this.started) return
    await this.ensureLoaded()
    await this.pauseLegacyGroupProjectSchedules()
    this.sendText = sendText
    await this.recoverInterrupted()
    this.started = true
    this.interval = setInterval(() => {
      void this.tick().catch((error: unknown) => {
        this.logger?.warn(`定时任务检查失败：${errorName(error)}`)
      })
    }, this.tickMs)
    this.interval.unref?.()
    await this.tick()
  }

  stop(): void {
    if (this.interval) clearInterval(this.interval)
    this.interval = undefined
    this.started = false
  }

  async waitForIdle(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight])
    }
  }

  async create(request: ScheduleCreateRequest): Promise<ScheduleRecord> {
    await this.ensureLoaded()
    if (!request.instruction.trim()) {
      throw new ScheduleError('任务描述不能为空。')
    }
    if (!validateTimeZone(request.timezone)) {
      throw new ScheduleError(`时区无效：${request.timezone}`)
    }
    if (request.backend === 'codex' && !request.projectPath?.trim()) {
      throw new ScheduleError(
        'backend=codex 需要项目路径，例如：/schedule backend=codex <项目路径> daily 09:00 :: <任务描述>',
      )
    }
    const now = this.now()
    const common = {
      id: '',
      chatId: request.chatId,
      kind: request.timing.kind,
      backend: request.backend,
      instruction: request.instruction.trim(),
      timezone: request.timezone,
      status: 'active' as const,
      catchUp: request.catchUp,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      ...(request.chatType === 'group' ? { chatType: 'group' as const } : {}),
      ...(request.threadId ? { threadId: request.threadId } : {}),
      ...(request.sourceMessageId ? { sourceMessageId: request.sourceMessageId } : {}),
    }
    let record: ScheduleRecord
    if (request.timing.kind === 'once') {
      if (!isValidTime(request.timing.localTime)) {
        throw new ScheduleError('一次性计划时间格式应为 YYYY-MM-DD HH:mm。')
      }
      const runAt = zonedDateTimeToUtc(
        request.timing.localDate,
        request.timing.localTime,
        request.timezone,
      )
      if (!runAt) {
        throw new ScheduleError('一次性计划时间无效。')
      }
      if (runAt.getTime() <= now.getTime()) {
        throw new ScheduleError('一次性计划时间必须晚于当前时间。')
      }
      record = {
        ...common,
        id: this.newId(),
        runAt: runAt.toISOString(),
        nextRunAt: runAt.toISOString(),
        ...(request.projectPath ? { projectPath: request.projectPath.trim() } : {}),
      }
    } else {
      if (!isValidTime(request.timing.localTime)) {
        throw new ScheduleError('每日计划时间格式应为 HH:mm。')
      }
      let nextRunAt: Date
      try {
        nextRunAt = nextDailyAfter(now, request.timing.localTime, request.timezone)
      } catch {
        throw new ScheduleError('无法计算每日计划的下次执行时间。')
      }
      record = {
        ...common,
        id: this.newId(),
        dailyTime: request.timing.localTime,
        nextRunAt: nextRunAt.toISOString(),
        ...(request.projectPath ? { projectPath: request.projectPath.trim() } : {}),
      }
    }
    await this.options.store.upsert(record)
    this.records.set(record.id, cloneRecord(record))
    return cloneRecord(record)
  }

  async list(chatId?: string, threadId?: string): Promise<ScheduleRecord[]> {
    await this.ensureLoaded()
    const records = [...this.records.values()]
      .filter((record) => recordMatchesScope(record, chatId, threadId))
      .map(cloneRecord)
    return records.sort((left, right) => {
      const leftActive = left.status === 'active' ? 0 : 1
      const rightActive = right.status === 'active' ? 0 : 1
      if (leftActive !== rightActive) return leftActive - rightActive
      if (leftActive === 0) {
        return (left.nextRunAt ?? '').localeCompare(right.nextRunAt ?? '')
      }
      return right.updatedAt.localeCompare(left.updatedAt)
    })
  }

  async remove(id: string, chatId?: string, threadId?: string): Promise<boolean> {
    await this.ensureLoaded()
    const record = this.records.get(id)
    if (!record || !recordMatchesScope(record, chatId, threadId)) return false
    const removed = await this.options.store.remove(id)
    if (removed) this.records.delete(id)
    return removed
  }

  async tick(now: Date = this.now()): Promise<void> {
    if (this.tickPromise) return this.tickPromise
    const current = this.performTick(now).finally(() => {
      if (this.tickPromise === current) this.tickPromise = undefined
    })
    this.tickPromise = current
    return current
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return
    await this.options.store.initialize()
    for (const record of await this.options.store.list()) {
      this.records.set(record.id, record)
    }
    this.loaded = true
  }

  private newId(): string {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const id = `schedule-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`
      if (!this.records.has(id)) return id
    }
    throw new ScheduleError('无法生成唯一计划 ID，请稍后重试。')
  }

  private async pauseLegacyGroupProjectRecord(record: ScheduleRecord): Promise<void> {
    if (record.chatType !== 'group') return
    if (record.backend !== 'codex' && !record.projectPath) return
    if (record.status !== 'active' && record.status !== 'running') return
    record.status = 'paused'
    record.lastStatus = 'skipped'
    record.lastError = '群聊项目操作已暂停，项目操作请在私聊中使用。'
    record.updatedAt = this.now().toISOString()
    delete record.nextRunAt
    await this.options.store.upsert(record).catch(() => undefined)
    this.records.set(record.id, cloneRecord(record))
  }

  private async pauseLegacyGroupProjectSchedules(): Promise<void> {
    for (const record of this.records.values()) {
      await this.pauseLegacyGroupProjectRecord(record)
    }
  }

  private async recoverInterrupted(): Promise<void> {
    const now = this.now()
    for (const [id, record] of this.records) {
      if (record.status !== 'running' && record.lastStatus !== 'running') continue
      if (record.status === 'running') {
        record.status = 'failed'
        delete record.nextRunAt
      }
      if (record.kind === 'daily' && record.status === 'active' && !record.nextRunAt && record.dailyTime) {
        try {
          record.nextRunAt = nextDailyAfter(now, record.dailyTime, record.timezone).toISOString()
        } catch {
          record.status = 'failed'
        }
      }
      record.lastStatus = 'failed'
      record.lastError = 'MyLuLu 重启时该次计划正在执行，未自动重试该次触发。'
      record.lastFinishedAt = now.toISOString()
      record.updatedAt = now.toISOString()
      await this.options.store.upsert(record)
      this.records.set(id, cloneRecord(record))
    }
  }

  private async performTick(now: Date): Promise<void> {
    const sendText = this.sendText
    if (!sendText) return
    for (const record of [...this.records.values()]) {
      if (
        record.chatType === 'group' &&
        (record.backend === 'codex' || Boolean(record.projectPath)) &&
        (record.status === 'active' || record.status === 'running')
      ) {
        await this.pauseLegacyGroupProjectRecord(record)
        continue
      }
      if (record.status !== 'active' || !record.nextRunAt) continue
      const scheduledFor = new Date(record.nextRunAt)
      if (!Number.isFinite(scheduledFor.getTime())) {
        await this.markInvalidTime(record, now)
        continue
      }
      if (scheduledFor.getTime() > now.getTime()) continue
      const triggerKey = `${record.id}:${scheduledFor.toISOString()}`
      if (record.lastTriggerKey === triggerKey) continue

      const missed = now.getTime() - scheduledFor.getTime() > this.catchUpGraceMs
      if (missed && !record.catchUp) {
        await this.skipMissed(record, now, scheduledFor)
        continue
      }

      let snapshot: ScheduleRecord
      try {
        snapshot = await this.prepareTrigger(record, now, scheduledFor)
      } catch (error) {
        this.logger?.warn(`准备定时任务失败：${errorName(error)}`)
        continue
      }
      const promise = this.executeRecord(snapshot, sendText)
      this.inFlight.add(promise)
      void promise.finally(() => {
        this.inFlight.delete(promise)
      })
    }
  }

  private async markInvalidTime(record: ScheduleRecord, now: Date): Promise<void> {
    record.lastStatus = 'failed'
    record.lastError = '计划保存的下次触发时间无效，未执行。'
    record.updatedAt = now.toISOString()
    record.lastFinishedAt = now.toISOString()
    if (record.kind === 'once') {
      record.status = 'failed'
      delete record.nextRunAt
    } else if (record.dailyTime) {
      try {
        record.nextRunAt = nextDailyAfter(now, record.dailyTime, record.timezone).toISOString()
      } catch {
        record.status = 'failed'
        delete record.nextRunAt
      }
    }
    await this.options.store.upsert(record).catch(() => undefined)
    this.records.set(record.id, cloneRecord(record))
  }

  private async skipMissed(
    record: ScheduleRecord,
    now: Date,
    scheduledFor: Date,
  ): Promise<void> {
    record.lastTriggerKey = `${record.id}:${scheduledFor.toISOString()}`
    record.lastScheduledFor = scheduledFor.toISOString()
    record.lastStatus = 'skipped'
    record.lastResult = '错过触发时间且未开启补执行，已跳过。'
    delete record.lastError
    record.lastFinishedAt = now.toISOString()
    record.updatedAt = now.toISOString()
    if (record.kind === 'once') {
      record.status = 'missed'
      delete record.nextRunAt
    } else if (record.dailyTime) {
      try {
        record.nextRunAt = nextDailyAfter(now, record.dailyTime, record.timezone).toISOString()
      } catch {
        record.status = 'failed'
        delete record.nextRunAt
      }
    }
    await this.options.store.upsert(record)
    this.records.set(record.id, cloneRecord(record))
  }

  private async prepareTrigger(
    record: ScheduleRecord,
    now: Date,
    scheduledFor: Date,
  ): Promise<ScheduleRecord> {
    record.lastTriggerKey = `${record.id}:${scheduledFor.toISOString()}`
    record.lastScheduledFor = scheduledFor.toISOString()
    record.lastStartedAt = now.toISOString()
    record.lastStatus = 'running'
    record.updatedAt = now.toISOString()
    delete record.lastResult
    delete record.lastError
    if (record.kind === 'once') {
      record.status = 'running'
      delete record.nextRunAt
    } else if (record.dailyTime) {
      record.nextRunAt = nextDailyAfter(now, record.dailyTime, record.timezone).toISOString()
    }
    await this.options.store.upsert(record).catch(() => undefined)
    this.records.set(record.id, cloneRecord(record))
    return cloneRecord(record)
  }

  private async executeRecord(
    snapshot: ScheduleRecord,
    sendText: ScheduleSendText,
  ): Promise<void> {
    let execution: ScheduleExecutionResult
    try {
      execution = await this.executor(snapshot, sendText)
    } catch (error) {
      this.logger?.warn(`定时任务执行失败：${errorName(error)}`)
      execution = {
        status: 'failed',
        error: '定时任务执行失败，请稍后查看任务状态。',
        alreadySent: false,
      }
    }
    const record = this.records.get(snapshot.id)
    if (!record) return
    const now = this.now()
    record.lastStatus = execution.status
    record.lastFinishedAt = now.toISOString()
    record.updatedAt = now.toISOString()
    if (execution.result) {
      record.lastResult = limitRecordText(execution.result, 2_000)
    } else {
      delete record.lastResult
    }
    if (execution.error) {
      record.lastError = limitRecordText(execution.error, 1_000)
    } else {
      delete record.lastError
    }
    if (record.kind === 'once') {
      record.status = execution.status
    } else {
      record.status = 'active'
    }
    await this.options.store.upsert(record).catch((error: unknown) => {
      this.logger?.warn(`保存定时任务结果失败：${errorName(error)}`)
    })
    this.records.set(record.id, cloneRecord(record))

    if (execution.alreadySent) return
    const message =
      execution.status === 'completed'
        ? `定时计划 ${record.id} 已执行。\n${execution.result ?? '已触发。'}`
        : `定时计划 ${record.id} 执行失败：${execution.error ?? '未知错误'}`
    try {
      await sendText(record.chatId, message, {
        ...(record.chatType === 'group' ? { chatType: 'group' as const } : {}),
        ...(record.threadId ? { threadId: record.threadId } : {}),
        ...(record.sourceMessageId ? { sourceMessageId: record.sourceMessageId } : {}),
      }, {
        scheduleId: record.id,
        ...(record.lastTriggerKey ?? record.lastScheduledFor
          ? { trigger: record.lastTriggerKey ?? record.lastScheduledFor }
          : {}),
      })
    } catch (error) {
      this.logger?.warn(`发送定时任务结果失败：${errorName(error)}`)
    }
  }
}

export function formatScheduleSummary(record: ScheduleRecord): string {
  const timing =
    record.kind === 'once'
      ? `一次性 ${formatZoned(record.runAt ?? record.lastScheduledFor ?? '', record.timezone)}`
      : `每日 ${record.dailyTime ?? ''}`
  const next =
    record.status === 'active' && record.nextRunAt
      ? ` · 下次 ${formatZoned(record.nextRunAt, record.timezone)}（${record.timezone}）`
      : ''
  const lines = [
    `计划 ${record.id}`,
    `状态：${record.status}`,
    `后端：${record.backend}`,
    `时间：${timing}${next}`,
  ]
  if (record.projectPath) lines.push(`项目：${record.projectPath}`)
  lines.push(`任务：${record.instruction}`)
  if (record.lastStatus) {
    lines.push(`最近状态：${record.lastStatus}`)
    if (record.lastResult) lines.push(`最近结果：${record.lastResult}`)
    if (record.lastError) lines.push(`最近错误：${record.lastError}`)
  }
  if (record.catchUp) lines.push('补执行：允许（仅补最近一次）')
  return lines.join('\n')
}
