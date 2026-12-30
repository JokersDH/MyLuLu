import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

import type { TaskNotifier, WorkerTask, WorkerTaskStatus } from '../workers/types.js'
import {
  buildTaskCard,
  type TaskCard,
  type TaskReplyTarget,
  type TaskTransport,
} from './task-card.js'
import {
  formatTaskNotification,
  formatTaskProgress,
  formatTaskStarted,
} from './worker-format.js'

/**
 * Unified, durable delivery outbox for MyLuLu.
 *
 * An Outbox record is one logical message. It is persisted before any delivery
 * attempt and keeps the same message ID across retries and process restarts.
 * Callers can supply a stable idempotency key (for example
 * `ticket:<ticketId>:final:<status>`); the derived message ID is
 * `outbox-<key>`.
 */

export type OutboxTarget = TaskReplyTarget

export type OutboxStatus = 'pending' | 'delivered' | 'failed' | 'channel-gone'

export type OutboxKind =
  | 'reply'
  | 'card'
  | 'card-update'
  | 'task-notification'
  | 'schedule-receipt'

export type OutboxErrorCategory =
  | 'channel-gone'
  | 'invalid-request'
  | 'network'
  | 'timeout'
  | 'rate-limit'
  | 'server'
  | 'unknown'

export type OutboxDeliveryVia = 'text' | 'card' | 'card-update'

export type OutboxPayload =
  | { mode: 'text'; text: string; task?: WorkerTask }
  | { mode: 'card'; text: string; card: TaskCard; task?: WorkerTask }
  | { mode: 'card-update'; text: string; card: TaskCard; task?: WorkerTask }

export interface OutboxErrorInfo {
  category: OutboxErrorCategory
  message: string
  retryable: boolean
  at: string
  code?: string | number
  status?: number
}

export interface OutboxRecord {
  id: string
  kind: OutboxKind
  target: OutboxTarget
  payload: OutboxPayload
  key?: string
  status: OutboxStatus
  attempts: number
  createdAt: string
  updatedAt: string
  nextAttemptAt?: string
  lastError?: OutboxErrorInfo
  cardMessageId?: string
  deliveredAt?: string
  deliveredVia?: OutboxDeliveryVia
}

/**
 * Normalized transport used by Outbox. `createOutboxTransport` adapts the
 * existing `TaskTransport` to this interface.
 */
export interface OutboxTransport {
  sendText(target: OutboxTarget, text: string, record: OutboxRecord): Promise<void>
  sendCard?(target: OutboxTarget, card: TaskCard, record: OutboxRecord): Promise<string>
  updateCard?(cardMessageId: string, card: TaskCard, record: OutboxRecord): Promise<void>
}

export interface OutboxOptions {
  filePath: string
  transport: OutboxTransport
  /** Injectable clock for deterministic retry scheduling and timestamps. */
  now?: () => Date | number
  /** Delay in milliseconds after a retryable failure; defaults to exponential backoff. */
  backoff?: (attempt: number, error: unknown, record: OutboxRecord) => number
  /** Retry classifier; defaults to `isRetryableError`. */
  retryable?: (error: unknown) => boolean
  /** Channel-gone classifier; defaults to `isChannelGoneError`. */
  channelGone?: (error: unknown) => boolean
  /** Error category classifier; defaults to `classifyOutboxError`. */
  classifyError?: (error: unknown) => OutboxErrorCategory
  /** Maximum delivery cycles before a retryable failure becomes `failed`. */
  maxAttempts?: number
  /** Default interval for `start()`; defaults to 5 seconds. */
  pollIntervalMs?: number
}

export interface OutboxDrainResult {
  attempted: number
  delivered: number
  failed: number
  channelGone: number
  pending: number
}

export interface OutboxEnqueueInput {
  target: OutboxTarget
  payload: OutboxPayload
  /** Stable idempotency key. Dedupe is by key first, then by explicit id. */
  key?: string
  /** Optional explicit stable message ID. */
  id?: string
  kind?: OutboxKind
  cardMessageId?: string
}

export interface OutboxMessageOptions {
  key?: string
  id?: string
}

export interface TextMessageInput extends OutboxMessageOptions {
  target: OutboxTarget
  text: string
}

export interface CardMessageInput extends OutboxMessageOptions {
  target: OutboxTarget
  card: TaskCard
  fallbackText: string
}

export interface CardUpdateMessageInput extends OutboxMessageOptions {
  target: OutboxTarget
  card: TaskCard
  fallbackText: string
  cardMessageId?: string
}

export interface TaskNotificationInput extends OutboxMessageOptions {
  task: WorkerTask
  phase: 'started' | 'progress' | 'final'
  /** Defaults to the task's ticketId (or task id). */
  ticketId?: string
  /** Overrides the generated text; defaults to the existing worker formatters. */
  text?: string
  /** Card content; `false` disables card delivery and sends text only. */
  card?: TaskCard | false
  /** Existing card to update for progress/final notifications. */
  cardMessageId?: string
}

export interface ScheduleReceiptInput extends OutboxMessageOptions {
  target: OutboxTarget
  text: string
  /** With `trigger`, derives `schedule:<scheduleId>:receipt:<trigger>` as the key. */
  scheduleId?: string
  trigger?: string
}

export interface OutboxStartOptions {
  intervalMs?: number
}

export const DEFAULT_OUTBOX_MAX_ATTEMPTS = 8
export const DEFAULT_OUTBOX_POLL_INTERVAL_MS = 5_000
const MAX_BACKOFF_MS = 300_000
const BASE_BACKOFF_MS = 1_000
const MAX_ERROR_MESSAGE_CHARS = 500

const OUTBOX_STATUSES: readonly OutboxStatus[] = [
  'pending',
  'delivered',
  'failed',
  'channel-gone',
]
const OUTBOX_KINDS: readonly OutboxKind[] = [
  'reply',
  'card',
  'card-update',
  'task-notification',
  'schedule-receipt',
]
const OUTBOX_ERROR_CATEGORIES: readonly OutboxErrorCategory[] = [
  'channel-gone',
  'invalid-request',
  'network',
  'timeout',
  'rate-limit',
  'server',
  'unknown',
]
const OUTBOX_DELIVERY_VIAS: readonly OutboxDeliveryVia[] = ['text', 'card', 'card-update']

const STATUS_SET = new Set<string>(OUTBOX_STATUSES)
const KIND_SET = new Set<string>(OUTBOX_KINDS)
const CATEGORY_SET = new Set<string>(OUTBOX_ERROR_CATEGORIES)
const DELIVERY_VIA_SET = new Set<string>(OUTBOX_DELIVERY_VIAS)

const GONE_NUMERIC_CODES = new Set<number>([230011, 230001, 404, 410])
const GONE_STRING_CODES = new Set<string>([
  '230011',
  '230001',
  '404',
  '410',
  'NOT_FOUND',
  'GONE',
  'THREAD_NOT_FOUND',
  'CHANNEL_GONE',
])
// "unreachable" is only a channel-gone signal when it refers to a target
// thread/chat; generic network errors such as "network unreachable" are
// transient transport failures.
const GONE_MESSAGE_PATTERN =
  /thread\s+not\s+found|\bdeleted\b|(?:thread|chat|topic|target|channel|conversation|message|card)[^|]{0,40}(?:unreachable|not\s+reachable)|不可达|已删除|不存在/i

const NETWORK_STRING_CODES = new Set<string>([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'EPIPE',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ERR_NETWORK',
  'ERR_SOCKET_CLOSED',
  'UND_ERR_SOCKET',
])
const TIMEOUT_STRING_CODES = new Set<string>([
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'TIMEOUT',
  'ABORT_ERR',
])
const INVALID_STRING_CODES = new Set<string>([
  'EINVAL',
  'EBADREQUEST',
  'BAD_REQUEST',
  'INVALID_REQUEST',
  'VALIDATION_ERROR',
  'VALIDATION',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'ERR_INVALID_ARG_TYPE',
  'UNSUPPORTED',
  'NOT_SUPPORTED',
])

export class OutboxFileError extends Error {
  readonly filePath: string

  constructor(filePath: string) {
    super(
      `Outbox 文件损坏：${filePath}。原文件未修改；请先备份并移走该文件后重启。`,
    )
    this.name = 'OutboxFileError'
    this.filePath = filePath
  }
}

class OutboxUnsupportedError extends Error {
  constructor(operation: 'card' | 'card-update') {
    super(
      operation === 'card'
        ? '当前通道不支持卡片创建'
        : '当前通道不支持卡片更新',
    )
    this.name = 'OutboxUnsupportedError'
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isOptionalNonEmptyString(value: unknown): value is string | undefined {
  return value === undefined || isNonEmptyString(value)
}

function isTimestamp(value: unknown): value is string {
  return isNonEmptyString(value) && Number.isFinite(Date.parse(value))
}

function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    return Number(value.trim())
  }
  return undefined
}

function requireKeyPart(value: string, name: string): string {
  if (!isNonEmptyString(value)) throw new TypeError(`${name} 必须是非空字符串。`)
  return value
}

export function ticketStartedKey(ticketId: string): string {
  return `ticket:${requireKeyPart(ticketId, 'ticketId')}:started`
}

export function ticketProgressKey(ticketId: string): string {
  return `ticket:${requireKeyPart(ticketId, 'ticketId')}:progress`
}

export function ticketFinalKey(ticketId: string, status: WorkerTaskStatus): string {
  return `ticket:${requireKeyPart(ticketId, 'ticketId')}:final:${requireKeyPart(
    status as string,
    'status',
  )}`
}

export function scheduleReceiptKey(scheduleId: string, trigger: string): string {
  return `schedule:${requireKeyPart(scheduleId, 'scheduleId')}:receipt:${requireKeyPart(
    trigger,
    'trigger',
  )}`
}

export function defaultBackoffMs(attempt: number): number {
  const normalized =
    Number.isFinite(attempt) && attempt >= 1 ? Math.floor(attempt) : 1
  return Math.min(BASE_BACKOFF_MS * 2 ** (normalized - 1), MAX_BACKOFF_MS)
}

interface ErrorSignals {
  codes: Array<string | number>
  statuses: number[]
  messages: string[]
}

function collectErrorSignals(error: unknown): ErrorSignals {
  const codes: Array<string | number> = []
  const statuses: number[] = []
  const messages: string[] = []
  const seen = new Set<object>()

  const visit = (value: unknown, depth: number): void => {
    if (value === undefined || value === null || depth > 3) return
    if (typeof value === 'string') {
      messages.push(value)
      return
    }
    if (typeof value === 'number' || typeof value === 'boolean') return
    if (typeof value !== 'object') return
    if (seen.has(value)) return
    seen.add(value)

    if (value instanceof Error) messages.push(value.message)
    const record = value as Record<string, unknown>
    for (const key of ['code', 'errCode', 'errorCode', 'subCode'] as const) {
      const raw = record[key]
      if (typeof raw === 'string' && raw.trim() !== '') codes.push(raw)
      else if (typeof raw === 'number' && Number.isFinite(raw)) codes.push(raw)
    }
    for (const key of ['status', 'statusCode', 'httpStatus'] as const) {
      const status = toFiniteNumber(record[key])
      if (status !== undefined) statuses.push(status)
    }
    for (const key of ['message', 'msg'] as const) {
      const raw = record[key]
      if (typeof raw === 'string') messages.push(raw)
    }
    for (const key of ['cause', 'response', 'data'] as const) {
      visit(record[key], depth + 1)
    }
  }

  visit(error, 0)
  return { codes, statuses, messages }
}

export function isChannelGoneError(error: unknown): boolean {
  const signals = collectErrorSignals(error)
  if (
    signals.statuses.some((status) => status === 404 || status === 410)
  ) {
    return true
  }
  for (const code of signals.codes) {
    if (typeof code === 'number' && GONE_NUMERIC_CODES.has(code)) return true
    if (typeof code === 'string' && GONE_STRING_CODES.has(code.trim().toUpperCase())) {
      return true
    }
  }
  return signals.messages.some((message) => GONE_MESSAGE_PATTERN.test(message))
}

export function classifyOutboxError(error: unknown): OutboxErrorCategory {
  if (isChannelGoneError(error)) return 'channel-gone'
  const signals = collectErrorSignals(error)
  let status = signals.statuses[0]
  let numericCode: number | undefined
  let stringCode: string | undefined
  for (const code of signals.codes) {
    if (typeof code === 'number' && numericCode === undefined) numericCode = code
    if (typeof code === 'string' && stringCode === undefined) {
      stringCode = code.trim().toUpperCase()
    }
  }
  // Some transport adapters put an HTTP status in `.code`.
  if (
    status === undefined &&
    numericCode !== undefined &&
    numericCode >= 100 &&
    numericCode <= 599
  ) {
    status = numericCode
  }
  if (status !== undefined) {
    if (status === 404 || status === 410) return 'channel-gone'
    if (status === 408) return 'timeout'
    if (status === 425) return 'network'
    if (status === 429) return 'rate-limit'
    if (status >= 500 && status <= 599) return 'server'
    if (status >= 400 && status <= 499) return 'invalid-request'
  }
  if (numericCode !== undefined && numericCode !== 0) {
    if (numericCode === 99991400 || numericCode === 11232) return 'rate-limit'
    if (numericCode === 408) return 'timeout'
    if (numericCode === 429) return 'rate-limit'
    if (numericCode >= 500 && numericCode <= 599) return 'server'
    // Business error codes from Feishu are generally permanent; network
    // failures surface as string codes or thrown errors without a code.
    return 'invalid-request'
  }
  if (stringCode !== undefined) {
    if (TIMEOUT_STRING_CODES.has(stringCode)) return 'timeout'
    if (NETWORK_STRING_CODES.has(stringCode)) return 'network'
    if (INVALID_STRING_CODES.has(stringCode)) return 'invalid-request'
  }
  if (isRecord(error) && typeof error.name === 'string') {
    if (error.name === 'AbortError' || error.name === 'TimeoutError') return 'timeout'
    if (error.name === 'ValidationError' || error.name === 'TypeError') {
      return 'invalid-request'
    }
  }
  const message = signals.messages.join(' | ')
  if (/timeout|timed out|超时/i.test(message)) return 'timeout'
  if (/rate.?limit|too many requests|frequency limit|限流|频率/i.test(message)) {
    return 'rate-limit'
  }
  if (
    /network|socket|econn|disconnect|offline|reset|refused|temporar|unavailable|try again|网络|暂时|服务不可用/i.test(
      message,
    )
  ) {
    return 'network'
  }
  if (
    /invalid|bad request|forbidden|unauthorized|unprocessable|malformed|unsupported|not supported|无效|参数错误|非法|不支持/i.test(
      message,
    )
  ) {
    return 'invalid-request'
  }
  return 'unknown'
}

export function isRetryableError(error: unknown): boolean {
  const category = classifyOutboxError(error)
  return category !== 'channel-gone' && category !== 'invalid-request'
}

function extractErrorCode(error: unknown): string | number | undefined {
  const signals = collectErrorSignals(error)
  for (const code of signals.codes) {
    if (typeof code === 'string') {
      if (code.trim() !== '') return code
    } else {
      return code
    }
  }
  return undefined
}

function extractErrorStatus(error: unknown): number | undefined {
  const signals = collectErrorSignals(error)
  const status = signals.statuses[0]
  if (status !== undefined) return status
  for (const code of signals.codes) {
    if (typeof code === 'number' && code >= 100 && code <= 599) return code
  }
  return undefined
}

function errorMessage(error: unknown): string {
  const signals = collectErrorSignals(error)
  const raw =
    signals.messages.find((message) => message.trim().length > 0) ??
    (typeof error === 'string' ? error : '未知错误')
  return raw.length > MAX_ERROR_MESSAGE_CHARS
    ? `${raw.slice(0, MAX_ERROR_MESSAGE_CHARS)}…`
    : raw
}

function normalizeTarget(value: unknown): OutboxTarget | undefined {
  if (!isRecord(value) || !isNonEmptyString(value.chatId)) return undefined
  if (value.chatType !== undefined && value.chatType !== 'group') return undefined
  if (!isOptionalNonEmptyString(value.threadId)) return undefined
  if (!isOptionalNonEmptyString(value.sourceMessageId)) return undefined
  const target: OutboxTarget = { chatId: value.chatId }
  if (value.chatType === 'group') target.chatType = 'group'
  if (value.threadId !== undefined) target.threadId = value.threadId
  if (value.sourceMessageId !== undefined) {
    target.sourceMessageId = value.sourceMessageId
  }
  return target
}

function cloneTarget(target: OutboxTarget): OutboxTarget {
  const clone: OutboxTarget = { chatId: target.chatId }
  if (target.chatType === 'group') clone.chatType = 'group'
  if (target.threadId !== undefined) clone.threadId = target.threadId
  if (target.sourceMessageId !== undefined) {
    clone.sourceMessageId = target.sourceMessageId
  }
  return clone
}

function targetFromTask(task: WorkerTask): OutboxTarget {
  const target: OutboxTarget = { chatId: task.chatId }
  if (task.chatType === 'group') target.chatType = 'group'
  if (task.threadId !== undefined) target.threadId = task.threadId
  if (task.sourceMessageId !== undefined) {
    target.sourceMessageId = task.sourceMessageId
  }
  return target
}

function isTaskLike(value: unknown): value is WorkerTask {
  return (
    isRecord(value) &&
    isNonEmptyString(value.id) &&
    isNonEmptyString(value.chatId) &&
    typeof value.status === 'string'
  )
}

function parsePayload(value: unknown): OutboxPayload | undefined {
  if (!isRecord(value)) return undefined
  const mode = value.mode
  if (mode !== 'text' && mode !== 'card' && mode !== 'card-update') return undefined
  if (!isNonEmptyString(value.text)) return undefined
  let task: WorkerTask | undefined
  if (value.task !== undefined) {
    if (!isTaskLike(value.task)) return undefined
    task = value.task
  }
  if (mode === 'text') {
    if (value.card !== undefined) return undefined
    const payload: OutboxPayload = { mode: 'text', text: value.text }
    if (task !== undefined) payload.task = task
    return payload
  }
  if (!isRecord(value.card)) return undefined
  const payload: OutboxPayload = { mode, text: value.text, card: value.card }
  if (task !== undefined) payload.task = task
  return payload
}

function parseErrorInfo(value: unknown): OutboxErrorInfo | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.category !== 'string' || !CATEGORY_SET.has(value.category)) {
    return undefined
  }
  if (typeof value.message !== 'string') return undefined
  if (typeof value.retryable !== 'boolean') return undefined
  if (!isTimestamp(value.at)) return undefined
  if (
    value.code !== undefined &&
    typeof value.code !== 'string' &&
    typeof value.code !== 'number'
  ) {
    return undefined
  }
  if (
    value.status !== undefined &&
    (typeof value.status !== 'number' || !Number.isFinite(value.status))
  ) {
    return undefined
  }
  const info: OutboxErrorInfo = {
    category: value.category as OutboxErrorCategory,
    message: value.message,
    retryable: value.retryable,
    at: value.at,
  }
  if (typeof value.code === 'string' || typeof value.code === 'number') {
    info.code = value.code
  }
  if (typeof value.status === 'number') info.status = value.status
  return info
}

function parseRecord(value: unknown): OutboxRecord | undefined {
  if (!isRecord(value)) return undefined
  if (!isNonEmptyString(value.id)) return undefined
  if (!isOptionalNonEmptyString(value.key)) return undefined
  if (typeof value.kind !== 'string' || !KIND_SET.has(value.kind)) return undefined
  const target = normalizeTarget(value.target)
  if (target === undefined) return undefined
  const payload = parsePayload(value.payload)
  if (payload === undefined) return undefined
  if (typeof value.status !== 'string' || !STATUS_SET.has(value.status)) return undefined
  if (!Number.isInteger(value.attempts) || (value.attempts as number) < 0) {
    return undefined
  }
  if (!isTimestamp(value.createdAt) || !isTimestamp(value.updatedAt)) return undefined
  if (value.nextAttemptAt !== undefined && !isTimestamp(value.nextAttemptAt)) {
    return undefined
  }
  if (value.deliveredAt !== undefined && !isTimestamp(value.deliveredAt)) {
    return undefined
  }
  if (!isOptionalNonEmptyString(value.cardMessageId)) return undefined
  if (
    value.deliveredVia !== undefined &&
    (typeof value.deliveredVia !== 'string' ||
      !DELIVERY_VIA_SET.has(value.deliveredVia))
  ) {
    return undefined
  }
  let lastError: OutboxErrorInfo | undefined
  if (value.lastError !== undefined) {
    lastError = parseErrorInfo(value.lastError)
    if (lastError === undefined) return undefined
  }
  const record: OutboxRecord = {
    id: value.id,
    kind: value.kind as OutboxKind,
    target,
    payload,
    status: value.status as OutboxStatus,
    attempts: value.attempts as number,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  }
  if (value.key !== undefined) record.key = value.key
  if (value.nextAttemptAt !== undefined) record.nextAttemptAt = value.nextAttemptAt
  if (lastError !== undefined) record.lastError = lastError
  if (value.cardMessageId !== undefined) record.cardMessageId = value.cardMessageId
  if (value.deliveredAt !== undefined) record.deliveredAt = value.deliveredAt
  if (value.deliveredVia !== undefined) {
    record.deliveredVia = value.deliveredVia as OutboxDeliveryVia
  }
  return record
}

function messageIdForKey(key: string): string {
  return key.startsWith('outbox-') ? key : `outbox-${key}`
}

function defaultKindForPayload(payload: OutboxPayload): OutboxKind {
  if (payload.mode === 'card') return 'card'
  if (payload.mode === 'card-update') return 'card-update'
  return 'reply'
}

type DeliveryOutcome =
  | {
      ok: true
      via: OutboxDeliveryVia
      cardMessageId?: string
      fallbackError?: unknown
    }
  | { ok: false; error: unknown }

export class Outbox {
  private readonly filePath: string
  private readonly transport: OutboxTransport
  private readonly nowFn: () => Date | number
  private readonly backoffFn: (
    attempt: number,
    error: unknown,
    record: OutboxRecord,
  ) => number
  private readonly retryableFn: (error: unknown) => boolean
  private readonly channelGoneFn: (error: unknown) => boolean
  private readonly classifyFn: (error: unknown) => OutboxErrorCategory
  private readonly maxAttempts: number
  private readonly pollIntervalMs: number

  private readonly records = new Map<string, OutboxRecord>()
  private readonly idsByKey = new Map<string, string>()
  private initPromise: Promise<void> | undefined
  private lock: Promise<void> = Promise.resolve()
  private drainPromise: Promise<OutboxDrainResult> | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private stopped = true

  constructor(options: OutboxOptions) {
    if (!isRecord(options)) throw new TypeError('Outbox options 无效。')
    if (!isNonEmptyString(options.filePath)) {
      throw new TypeError('Outbox filePath 必须是非空字符串。')
    }
    if (
      !isRecord(options.transport) ||
      typeof options.transport.sendText !== 'function'
    ) {
      throw new TypeError('Outbox transport 必须提供 sendText。')
    }
    if (
      options.transport.sendCard !== undefined &&
      typeof options.transport.sendCard !== 'function'
    ) {
      throw new TypeError('Outbox transport.sendCard 必须是函数。')
    }
    if (
      options.transport.updateCard !== undefined &&
      typeof options.transport.updateCard !== 'function'
    ) {
      throw new TypeError('Outbox transport.updateCard 必须是函数。')
    }
    for (const key of [
      'now',
      'backoff',
      'retryable',
      'channelGone',
      'classifyError',
    ] as const) {
      if (options[key] !== undefined && typeof options[key] !== 'function') {
        throw new TypeError(`Outbox ${key} 必须是函数。`)
      }
    }
    const maxAttempts = options.maxAttempts ?? DEFAULT_OUTBOX_MAX_ATTEMPTS
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
      throw new RangeError('Outbox maxAttempts 必须是正整数。')
    }
    const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_OUTBOX_POLL_INTERVAL_MS
    if (!Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
      throw new RangeError('Outbox pollIntervalMs 必须是正数。')
    }

    this.filePath = options.filePath
    this.transport = options.transport
    this.nowFn = options.now ?? (() => new Date())
    this.backoffFn =
      options.backoff ?? ((attempt) => defaultBackoffMs(attempt))
    this.retryableFn = options.retryable ?? isRetryableError
    this.channelGoneFn = options.channelGone ?? isChannelGoneError
    this.classifyFn = options.classifyError ?? classifyOutboxError
    this.maxAttempts = maxAttempts
    this.pollIntervalMs = pollIntervalMs
  }

  async initialize(): Promise<void> {
    if (this.initPromise === undefined) {
      this.initPromise = this.load()
    }
    return this.initPromise
  }

  async list(): Promise<OutboxRecord[]> {
    await this.initialize()
    return [...this.records.values()].map((record) => structuredClone(record))
  }

  async get(idOrKey: string): Promise<OutboxRecord | undefined> {
    await this.initialize()
    const id = this.records.has(idOrKey) ? idOrKey : this.idsByKey.get(idOrKey)
    if (id === undefined) return undefined
    const record = this.records.get(id)
    return record === undefined ? undefined : structuredClone(record)
  }

  /**
   * Persist one logical message. If its key or id already exists, the existing
   * record is returned unchanged and no second message is created.
   */
  async enqueue(input: OutboxEnqueueInput): Promise<OutboxRecord> {
    await this.initialize()
    if (!isRecord(input)) throw new TypeError('Outbox 入队参数无效。')
    const target = normalizeTarget(input.target)
    if (target === undefined) throw new TypeError('Outbox target 无效。')
    const payload = parsePayload(input.payload)
    if (payload === undefined) throw new TypeError('Outbox payload 无效。')
    if (input.key !== undefined && !isNonEmptyString(input.key)) {
      throw new TypeError('Outbox key 必须是非空字符串。')
    }
    if (input.id !== undefined && !isNonEmptyString(input.id)) {
      throw new TypeError('Outbox id 必须是非空字符串。')
    }
    if (
      input.kind !== undefined &&
      (typeof input.kind !== 'string' || !KIND_SET.has(input.kind))
    ) {
      throw new TypeError('Outbox kind 无效。')
    }
    if (
      input.cardMessageId !== undefined &&
      !isNonEmptyString(input.cardMessageId)
    ) {
      throw new TypeError('Outbox cardMessageId 必须是非空字符串。')
    }
    const key = input.key
    const requestedId = input.id
    const kind = input.kind ?? defaultKindForPayload(payload)
    const clonedTarget = cloneTarget(target)
    const clonedPayload = structuredClone(payload)
    const cardMessageId = input.cardMessageId

    return this.withLock(async () => {
      let existingId: string | undefined
      if (key !== undefined) existingId = this.idsByKey.get(key)
      if (
        existingId === undefined &&
        requestedId !== undefined &&
        this.records.has(requestedId)
      ) {
        existingId = requestedId
      }
      if (existingId !== undefined) {
        const existing = this.records.get(existingId)
        if (existing !== undefined) {
          if (key !== undefined && existing.key !== key) {
            throw new Error(`Outbox 幂等键与已有消息 ID 冲突：${existingId}`)
          }
          if (requestedId !== undefined && existing.id !== requestedId) {
            throw new Error(`Outbox 消息 ID 冲突：${requestedId}`)
          }
          return structuredClone(existing)
        }
      }

      const nowMs = this.nowMs()
      const iso = new Date(nowMs).toISOString()
      let id: string
      if (requestedId !== undefined) {
        id = requestedId
      } else if (key !== undefined) {
        id = messageIdForKey(key)
      } else {
        do {
          id = `outbox-${nowMs.toString(36)}-${randomBytes(6).toString('hex')}`
        } while (this.records.has(id))
      }
      if (this.records.has(id)) {
        throw new Error(`Outbox 消息 ID 已存在：${id}`)
      }

      const record: OutboxRecord = {
        id,
        kind,
        target: clonedTarget,
        payload: clonedPayload,
        status: 'pending',
        attempts: 0,
        createdAt: iso,
        updatedAt: iso,
      }
      if (key !== undefined) record.key = key
      if (cardMessageId !== undefined) record.cardMessageId = cardMessageId
      this.records.set(id, record)
      if (key !== undefined) this.idsByKey.set(key, id)
      try {
        await this.persist()
      } catch (error) {
        this.records.delete(id)
        if (key !== undefined && this.idsByKey.get(key) === id) {
          this.idsByKey.delete(key)
        }
        throw error
      }
      return structuredClone(record)
    })
  }

  async enqueueText(input: TextMessageInput): Promise<OutboxRecord> {
    if (!isRecord(input)) throw new TypeError('Outbox 文本参数无效。')
    return this.enqueue({
      target: input.target,
      payload: { mode: 'text', text: input.text },
      kind: 'reply',
      ...(input.key !== undefined ? { key: input.key } : {}),
      ...(input.id !== undefined ? { id: input.id } : {}),
    })
  }

  async replyText(
    target: OutboxTarget,
    text: string,
    options: OutboxMessageOptions = {},
  ): Promise<OutboxRecord> {
    const record = await this.enqueueText({
      target,
      text,
      ...(options.key !== undefined ? { key: options.key } : {}),
      ...(options.id !== undefined ? { id: options.id } : {}),
    })
    await this.drain()
    return (await this.get(record.id)) ?? record
  }

  async enqueueCard(input: CardMessageInput): Promise<OutboxRecord> {
    if (!isRecord(input)) throw new TypeError('Outbox 卡片参数无效。')
    return this.enqueue({
      target: input.target,
      payload: { mode: 'card', text: input.fallbackText, card: input.card },
      kind: 'card',
      ...(input.key !== undefined ? { key: input.key } : {}),
      ...(input.id !== undefined ? { id: input.id } : {}),
    })
  }

  async createCard(
    target: OutboxTarget,
    card: TaskCard,
    fallbackText: string,
    options: OutboxMessageOptions = {},
  ): Promise<OutboxRecord> {
    const record = await this.enqueueCard({
      target,
      card,
      fallbackText,
      ...(options.key !== undefined ? { key: options.key } : {}),
      ...(options.id !== undefined ? { id: options.id } : {}),
    })
    await this.drain()
    return (await this.get(record.id)) ?? record
  }

  async enqueueCardUpdate(input: CardUpdateMessageInput): Promise<OutboxRecord> {
    if (!isRecord(input)) throw new TypeError('Outbox 卡片更新参数无效。')
    return this.enqueue({
      target: input.target,
      payload: { mode: 'card-update', text: input.fallbackText, card: input.card },
      kind: 'card-update',
      ...(input.cardMessageId !== undefined
        ? { cardMessageId: input.cardMessageId }
        : {}),
      ...(input.key !== undefined ? { key: input.key } : {}),
      ...(input.id !== undefined ? { id: input.id } : {}),
    })
  }

  async updateCard(
    target: OutboxTarget,
    cardMessageId: string | undefined,
    card: TaskCard,
    fallbackText: string,
    options: OutboxMessageOptions = {},
  ): Promise<OutboxRecord> {
    const record = await this.enqueueCardUpdate({
      target,
      card,
      fallbackText,
      ...(cardMessageId !== undefined ? { cardMessageId } : {}),
      ...(options.key !== undefined ? { key: options.key } : {}),
      ...(options.id !== undefined ? { id: options.id } : {}),
    })
    await this.drain()
    return (await this.get(record.id)) ?? record
  }

  async enqueueTaskNotification(
    input: TaskNotificationInput,
  ): Promise<OutboxRecord> {
    if (!isRecord(input)) throw new TypeError('Outbox 任务通知参数无效。')
    if (!isTaskLike(input.task)) {
      throw new TypeError('Outbox 任务通知缺少有效的 task。')
    }
    const { task, phase } = input
    if (phase !== 'started' && phase !== 'progress' && phase !== 'final') {
      throw new TypeError('Outbox 任务通知 phase 无效。')
    }
    const ticketId = input.ticketId ?? task.ticketId ?? task.id
    if (!isNonEmptyString(ticketId)) {
      throw new TypeError('Outbox 任务通知缺少有效的 ticketId。')
    }
    const key =
      input.key ??
      (phase === 'final'
        ? ticketFinalKey(ticketId, task.status)
        : phase === 'progress'
          ? ticketProgressKey(ticketId)
          : ticketStartedKey(ticketId))
    if (input.key !== undefined && !isNonEmptyString(input.key)) {
      throw new TypeError('Outbox key 必须是非空字符串。')
    }
    if (input.cardMessageId !== undefined && !isNonEmptyString(input.cardMessageId)) {
      throw new TypeError('Outbox cardMessageId 必须是非空字符串。')
    }
    const text =
      input.text ??
      (phase === 'started'
        ? formatTaskStarted(task)
        : phase === 'progress'
          ? formatTaskProgress(task)
          : formatTaskNotification(task))
    if (!isNonEmptyString(text)) {
      throw new TypeError('Outbox 任务通知文本不能为空。')
    }
    let card: TaskCard | undefined
    if (input.card !== false) {
      card = input.card ?? buildTaskCard(task)
    }
    const target = targetFromTask(task)
    let payload: OutboxPayload
    if (phase === 'started') {
      payload =
        card !== undefined
          ? { mode: 'card', text, card, task }
          : { mode: 'text', text, task }
    } else if (input.cardMessageId !== undefined && card !== undefined) {
      payload = { mode: 'card-update', text, card, task }
    } else {
      payload = { mode: 'text', text, task }
    }
    return this.enqueue({
      target,
      payload,
      kind: 'task-notification',
      key,
      ...(input.id !== undefined ? { id: input.id } : {}),
      ...(input.cardMessageId !== undefined
        ? { cardMessageId: input.cardMessageId }
        : {}),
    })
  }

  async notifyTask(input: TaskNotificationInput): Promise<OutboxRecord> {
    const record = await this.enqueueTaskNotification(input)
    await this.drain()
    return (await this.get(record.id)) ?? record
  }

  async enqueueScheduleReceipt(
    input: ScheduleReceiptInput,
  ): Promise<OutboxRecord> {
    if (!isRecord(input)) throw new TypeError('Outbox 计划回执参数无效。')
    if (
      input.scheduleId !== undefined &&
      !isNonEmptyString(input.scheduleId)
    ) {
      throw new TypeError('Outbox scheduleId 必须是非空字符串。')
    }
    if (input.trigger !== undefined && !isNonEmptyString(input.trigger)) {
      throw new TypeError('Outbox trigger 必须是非空字符串。')
    }
    let key = input.key
    if (
      key === undefined &&
      input.scheduleId !== undefined &&
      input.trigger !== undefined
    ) {
      key = scheduleReceiptKey(input.scheduleId, input.trigger)
    }
    if (
      key === undefined &&
      (input.scheduleId !== undefined || input.trigger !== undefined)
    ) {
      throw new TypeError(
        'Outbox 计划回执需要同时提供 scheduleId 和 trigger，或显式提供 key。',
      )
    }
    return this.enqueue({
      target: input.target,
      payload: { mode: 'text', text: input.text },
      kind: 'schedule-receipt',
      ...(key !== undefined ? { key } : {}),
      ...(input.id !== undefined ? { id: input.id } : {}),
    })
  }

  async sendScheduleReceipt(
    input: ScheduleReceiptInput,
  ): Promise<OutboxRecord> {
    const record = await this.enqueueScheduleReceipt(input)
    await this.drain()
    return (await this.get(record.id)) ?? record
  }

  /**
   * Deliver all pending records that are due. Concurrent calls share one drain;
   * each record is attempted at most once per drain pass.
   */
  async drain(): Promise<OutboxDrainResult> {
    await this.initialize()
    if (this.drainPromise !== undefined) return this.drainPromise
    const run = this.drainInternal()
    this.drainPromise = run
    try {
      return await run
    } finally {
      if (this.drainPromise === run) this.drainPromise = undefined
    }
  }

  /**
   * Load persisted records, drain once, then keep draining on an unref-ed timer.
   */
  async start(options: OutboxStartOptions = {}): Promise<void> {
    await this.initialize()
    const intervalMs = options.intervalMs ?? this.pollIntervalMs
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
      throw new RangeError('Outbox 轮询间隔必须是正数。')
    }
    this.stopped = false
    this.clearTimer()
    await this.drain()
    if (this.stopped) return
    this.scheduleTimer(intervalMs)
  }

  /** Stop timer-driven draining. An in-flight drain finishes on its own. */
  stop(): void {
    this.stopped = true
    this.clearTimer()
  }

  private async load(): Promise<void> {
    let text: string
    try {
      text = await readFile(this.filePath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.records.clear()
        this.idsByKey.clear()
        return
      }
      throw error
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new OutboxFileError(this.filePath)
    }
    if (!Array.isArray(parsed)) throw new OutboxFileError(this.filePath)
    const records = new Map<string, OutboxRecord>()
    const idsByKey = new Map<string, string>()
    for (const item of parsed) {
      const record = parseRecord(item)
      if (record === undefined || records.has(record.id)) {
        throw new OutboxFileError(this.filePath)
      }
      if (record.key !== undefined) {
        if (idsByKey.has(record.key)) throw new OutboxFileError(this.filePath)
        idsByKey.set(record.key, record.id)
      }
      records.set(record.id, record)
    }
    this.records.clear()
    this.idsByKey.clear()
    for (const [id, record] of records) this.records.set(id, record)
    for (const [key, id] of idsByKey) this.idsByKey.set(key, id)
  }

  private async persist(): Promise<void> {
    const directory = path.dirname(this.filePath)
    const temporary = path.join(
      directory,
      `.${path.basename(this.filePath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
    )
    await mkdir(directory, { recursive: true, mode: 0o700 })
    try {
      await writeFile(
        temporary,
        `${JSON.stringify([...this.records.values()], null, 2)}\n`,
        { encoding: 'utf8', mode: 0o600, flag: 'wx' },
      )
      await rename(temporary, this.filePath)
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined)
      throw error
    }
  }

  private async withLock<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.lock
    let release!: () => void
    this.lock = new Promise<void>((resolve) => {
      release = resolve
    })
    await previous
    try {
      return await operation()
    } finally {
      release()
    }
  }

  private nowMs(): number {
    const value = this.nowFn()
    const date = value instanceof Date ? value : new Date(value)
    return date.getTime()
  }

  private async drainInternal(): Promise<OutboxDrainResult> {
    const attempted = new Set<string>()
    const summary: OutboxDrainResult = {
      attempted: 0,
      delivered: 0,
      failed: 0,
      channelGone: 0,
      pending: 0,
    }

    for (;;) {
      const due = await this.withLock(async () => {
        const now = this.nowMs()
        const selected: OutboxRecord[] = []
        for (const record of this.records.values()) {
          if (record.status !== 'pending') continue
          if (attempted.has(record.id)) continue
          if (record.nextAttemptAt !== undefined) {
            const dueAt = Date.parse(record.nextAttemptAt)
            if (Number.isFinite(dueAt) && dueAt > now) continue
          }
          selected.push(structuredClone(record))
        }
        return selected
      })
      if (due.length === 0) break

      for (const snapshot of due) {
        attempted.add(snapshot.id)
        const nowMs = this.nowMs()
        const attemptAt = new Date(nowMs).toISOString()
        let outcome: DeliveryOutcome
        try {
          outcome = await this.attemptDelivery(snapshot)
        } catch (error) {
          outcome = { ok: false, error }
        }

        await this.withLock(async () => {
          const current = this.records.get(snapshot.id)
          if (current === undefined || current.status !== 'pending') return
          const attempts = current.attempts + 1
          current.attempts = attempts
          current.updatedAt = attemptAt
          summary.attempted += 1

          if (outcome.ok) {
            current.status = 'delivered'
            current.deliveredAt = attemptAt
            current.deliveredVia = outcome.via
            if (outcome.cardMessageId !== undefined) {
              current.cardMessageId = outcome.cardMessageId
            }
            delete current.nextAttemptAt
            if (outcome.fallbackError !== undefined) {
              current.lastError = this.buildErrorInfo(
                outcome.fallbackError,
                attemptAt,
              )
            }
            summary.delivered += 1
          } else {
            const error = outcome.error
            const category = this.classifyFn(error)
            const gone = category === 'channel-gone' || this.channelGoneFn(error)
            const info = this.buildErrorInfo(error, attemptAt, category, gone)
            current.lastError = info
            delete current.nextAttemptAt
            if (gone) {
              current.status = 'channel-gone'
              summary.channelGone += 1
            } else if (!info.retryable || attempts >= this.maxAttempts) {
              current.status = 'failed'
              summary.failed += 1
            } else {
              current.status = 'pending'
              const requested = this.backoffFn(
                attempts,
                error,
                structuredClone(current),
              )
              const delay =
                Number.isFinite(requested) && requested >= 0
                  ? Math.min(Math.floor(requested), 2_147_483_647)
                  : defaultBackoffMs(attempts)
              current.nextAttemptAt = new Date(nowMs + delay).toISOString()
            }
          }
          await this.persist()
        })
      }
    }

    for (const record of this.records.values()) {
      if (record.status === 'pending') summary.pending += 1
    }
    return summary
  }

  private buildErrorInfo(
    error: unknown,
    at: string,
    category?: OutboxErrorCategory,
    channelGone?: boolean,
  ): OutboxErrorInfo {
    const resolvedCategory = category ?? this.classifyFn(error)
    const gone = channelGone ?? resolvedCategory === 'channel-gone'
    const retryable = gone ? false : this.retryableFn(error)
    const info: OutboxErrorInfo = {
      category: gone ? 'channel-gone' : resolvedCategory,
      message: errorMessage(error),
      retryable,
      at,
    }
    const code = extractErrorCode(error)
    if (code !== undefined) info.code = code
    const status = extractErrorStatus(error)
    if (status !== undefined) info.status = status
    return info
  }

  private async attemptDelivery(record: OutboxRecord): Promise<DeliveryOutcome> {
    const { payload } = record
    if (payload.mode === 'text') {
      await this.transport.sendText(record.target, payload.text, record)
      return { ok: true, via: 'text' }
    }
    if (payload.mode === 'card') {
      if (this.transport.sendCard !== undefined) {
        try {
          const cardMessageId = await this.transport.sendCard(
            record.target,
            payload.card,
            record,
          )
          if (isNonEmptyString(cardMessageId)) {
            return { ok: true, via: 'card', cardMessageId }
          }
          return await this.fallbackToText(
            record,
            new Error('卡片发送未返回消息 ID'),
          )
        } catch (error) {
          return await this.fallbackToText(record, error)
        }
      }
      return await this.fallbackToText(record, new OutboxUnsupportedError('card'))
    }
    if (
      record.cardMessageId !== undefined &&
      this.transport.updateCard !== undefined
    ) {
      try {
        await this.transport.updateCard(
          record.cardMessageId,
          payload.card,
          record,
        )
        return { ok: true, via: 'card-update' }
      } catch (error) {
        return await this.fallbackToText(record, error)
      }
    }
    return await this.fallbackToText(
      record,
      record.cardMessageId === undefined
        ? undefined
        : new OutboxUnsupportedError('card-update'),
    )
  }

  private async fallbackToText(
    record: OutboxRecord,
    cause: unknown,
  ): Promise<DeliveryOutcome> {
    try {
      await this.transport.sendText(record.target, record.payload.text, record)
      if (cause === undefined) return { ok: true, via: 'text' }
      return { ok: true, via: 'text', fallbackError: cause }
    } catch (error) {
      return { ok: false, error }
    }
  }

  private scheduleTimer(intervalMs: number): void {
    if (this.timer !== undefined || this.stopped) return
    const timer = setTimeout(() => {
      this.timer = undefined
      if (this.stopped) return
      void this.drain()
        .catch(() => undefined)
        .finally(() => {
          if (!this.stopped) this.scheduleTimer(intervalMs)
        })
    }, intervalMs)
    timer.unref?.()
    this.timer = timer
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
  }
}

/**
 * Adapt the existing Feishu/TaskTransport surface to the Outbox transport.
 * Task notifications prefer `sendTaskText`/`sendTaskCard`; ordinary replies
 * prefer `sendTargetText`; minimal transports fall back to `sendText`.
 */
export function createOutboxTransport(transport: TaskTransport): OutboxTransport {
  if (!isRecord(transport) || typeof transport.sendText !== 'function') {
    throw new TypeError('TaskTransport 必须提供 sendText。')
  }
  const sendText = transport.sendText
  const sendTargetText = transport.sendTargetText
  const sendTaskText = transport.sendTaskText
  const sendCard = transport.sendCard
  const sendTaskCard = transport.sendTaskCard
  const updateCard = transport.updateCard
  const adapter: OutboxTransport = {
    async sendText(target, text, record) {
      const task = record.payload.task
      if (task !== undefined && sendTaskText !== undefined) {
        await sendTaskText(task, text)
        return
      }
      if (sendTargetText !== undefined) {
        await sendTargetText(target, text)
        return
      }
      await sendText(target.chatId, text)
    },
    ...(sendCard !== undefined || sendTaskCard !== undefined
      ? {
          async sendCard(
            target: OutboxTarget,
            card: TaskCard,
            record: OutboxRecord,
          ): Promise<string> {
            const task = record.payload.task
            if (task !== undefined && sendTaskCard !== undefined) {
              return sendTaskCard(task, card)
            }
            if (sendCard !== undefined) {
              return sendCard(target.chatId, card)
            }
            throw new OutboxUnsupportedError('card')
          },
        }
      : {}),
    ...(updateCard !== undefined
      ? {
          async updateCard(cardMessageId: string, card: TaskCard): Promise<void> {
            await updateCard(cardMessageId, card)
          },
        }
      : {}),
  }
  return adapter
}

/**
 * TaskNotifier adapter for the existing worker dispatcher. Group chats are
 * suppressed by default to preserve MyLuLu's current privacy policy.
 */
export function createOutboxTaskNotifier(
  outbox: Outbox,
  options: { notifyGroup?: boolean } = {},
): TaskNotifier {
  const notifyGroup = options.notifyGroup ?? false
  return {
    async notifyStarted(task) {
      if (task.chatType === 'group' && !notifyGroup) return undefined
      const record = await outbox.notifyTask({
        task,
        phase: 'started',
        ...(task.cardMessageId !== undefined
          ? { cardMessageId: task.cardMessageId }
          : {}),
      })
      return record.cardMessageId
    },
    async notifyProgress(task) {
      if (task.chatType === 'group' && !notifyGroup) return
      await outbox.notifyTask({
        task,
        phase: 'progress',
        ...(task.cardMessageId !== undefined
          ? { cardMessageId: task.cardMessageId }
          : {}),
      })
    },
    async notifyFinal(task) {
      if (task.chatType === 'group' && !notifyGroup) return
      await outbox.notifyTask({
        task,
        phase: 'final',
        ...(task.cardMessageId !== undefined
          ? { cardMessageId: task.cardMessageId }
          : {}),
      })
    },
  }
}
