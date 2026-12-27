import * as lark from '@larksuiteoapi/node-sdk'

import type { FeishuCredentials } from '../config.js'

export interface Incoming {
  chatId: string
  messageId: string
  text: string
}

export type SendText = (chatId: string, text: string) => Promise<void>
export type IncomingHandler = (message: Incoming, sendText: SendText) => void | Promise<void>

export interface ChannelLogger {
  info(message: string): void
  warn(message: string): void
  error(message: string): void
}

export interface FeishuSendRequest {
  params: { receive_id_type: 'chat_id' }
  data: { receive_id: string; msg_type: 'text'; content: string }
}

export interface FeishuSendResponse {
  code?: number | undefined
  msg?: string | undefined
}

export interface FeishuSendApi {
  im: {
    message: {
      create(payload: FeishuSendRequest): Promise<FeishuSendResponse>
    }
  }
}

export class FeishuApiError extends Error {
  readonly code: number | undefined

  constructor(code: number | undefined) {
    super(
      code === undefined
        ? '飞书发送失败（未返回业务成功码）'
        : `飞书发送失败（业务码 ${code}）`,
    )
    this.name = 'FeishuApiError'
    this.code = code
  }
}

export function createFeishuTextSender(api: FeishuSendApi): SendText {
  return async (chatId, text) => {
    const response = await api.im.message.create({
      params: { receive_id_type: 'chat_id' },
      data: {
        receive_id: chatId,
        msg_type: 'text',
        content: JSON.stringify({ text }),
      },
    })
    if (response.code !== 0) {
      throw new FeishuApiError(response.code)
    }
  }
}

export type IgnoredReason =
  | 'malformed'
  | 'not-private'
  | 'not-text'
  | 'not-user'
  | 'empty'

export type ParsedMessage =
  | { accepted: true; message: Incoming }
  | { accepted: false; reason: IgnoredReason }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

export function parseMessageEvent(event: unknown): ParsedMessage {
  if (!isRecord(event) || !isRecord(event.sender) || !isRecord(event.message)) {
    return { accepted: false, reason: 'malformed' }
  }

  const { sender, message } = event
  if (typeof sender.sender_type !== 'string') {
    return { accepted: false, reason: 'malformed' }
  }
  if (sender.sender_type !== 'user') {
    return { accepted: false, reason: 'not-user' }
  }
  if (message.chat_type !== 'p2p') {
    return { accepted: false, reason: 'not-private' }
  }
  if (message.message_type !== 'text') {
    return { accepted: false, reason: 'not-text' }
  }
  if (
    typeof message.message_id !== 'string' ||
    typeof message.chat_id !== 'string' ||
    typeof message.content !== 'string' ||
    !message.message_id.trim() ||
    !message.chat_id.trim()
  ) {
    return { accepted: false, reason: 'malformed' }
  }

  let content: unknown
  try {
    content = JSON.parse(message.content)
  } catch {
    return { accepted: false, reason: 'malformed' }
  }

  if (!isRecord(content) || typeof content.text !== 'string') {
    return { accepted: false, reason: 'malformed' }
  }
  if (!content.text.trim()) {
    return { accepted: false, reason: 'empty' }
  }

  return {
    accepted: true,
    message: {
      chatId: message.chat_id,
      messageId: message.message_id,
      text: content.text,
    },
  }
}

export class RecentMessageIds {
  private readonly ids = new Set<string>()

  constructor(private readonly limit = 1000) {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new RangeError('message ID limit must be a positive integer')
    }
  }

  accept(messageId: string): boolean {
    if (this.ids.has(messageId)) return false
    if (this.ids.size >= this.limit) {
      const oldest = this.ids.values().next().value
      if (oldest !== undefined) this.ids.delete(oldest)
    }
    this.ids.add(messageId)
    return true
  }
}

export interface DispatchOptions {
  onMessage: IncomingHandler
  sendText: SendText
  seen: RecentMessageIds
  logger?: ChannelLogger
  onError?: (error: unknown) => void
}

export interface DispatchResult {
  accepted: boolean
  message?: Incoming
  task?: Promise<void>
}

function errorLabel(error: unknown): string {
  if (error instanceof FeishuApiError) {
    return `FeishuApiError:${error.code ?? 'missing-code'}`
  }
  if (error instanceof Error) {
    if (error.name === 'DshError') {
      const kind: unknown = Reflect.get(error, 'kind')
      const code: unknown = Reflect.get(error, 'code')
      if (typeof kind === 'string' && /^[a-z-]+$/.test(kind)) {
        const safeCode = typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? `:${code}` : ''
        return `DshError:${kind}${safeCode}`
      }
    }
    return error.name || 'Error'
  }
  return typeof error
}

export function dispatchMessageEvent(event: unknown, options: DispatchOptions): DispatchResult {
  const parsed = parseMessageEvent(event)
  if (!parsed.accepted) {
    options.logger?.info(`忽略飞书消息：${parsed.reason}`)
    return { accepted: false }
  }
  if (!options.seen.accept(parsed.message.messageId)) {
    options.logger?.info('忽略飞书消息：duplicate')
    return { accepted: false }
  }

  options.logger?.info('收到飞书私聊文字消息')
  const task = Promise.resolve()
    .then(async () => {
      await options.onMessage(parsed.message, options.sendText)
      try {
        options.logger?.info('本轮消息处理完成')
      } catch {
        // Logging must never break processing of the next message.
      }
    })
    .catch((error: unknown) => {
      try {
        options.onError?.(error)
      } catch {
        // Error reporting must never break processing of the next message.
      }
      try {
        options.logger?.error(`处理消息失败：${errorLabel(error)}`)
      } catch {
        // Logging must never break processing of the next message.
      }
    })

  return { accepted: true, message: parsed.message, task }
}

export interface FeishuChannel {
  sendText: SendText
  start(): Promise<void>
  close(): void
}

export interface FeishuChannelOptions {
  logger?: ChannelLogger
  dedupe?: RecentMessageIds
  onTask?: (task: Promise<void>) => void
}

function assertFeishuAppId(appId: string): void {
  if (!/^cli_[0-9a-fA-F]{16}$/.test(appId)) {
    throw new Error('FEISHU_APP_ID 格式无效（应为 cli_ 开头加 16 位十六进制字符）')
  }
}

export function createFeishuChannel(
  credentials: FeishuCredentials,
  onMessage: IncomingHandler,
  options: FeishuChannelOptions = {},
): FeishuChannel {
  assertFeishuAppId(credentials.appId)

  const client = new lark.Client({
    appId: credentials.appId,
    appSecret: credentials.appSecret,
    domain: lark.Domain.Feishu,
    loggerLevel: lark.LoggerLevel.warn,
    source: 'mylulu',
  })
  const sendText = createFeishuTextSender(client)
  const seen = options.dedupe ?? new RecentMessageIds()
  const dispatchOptions: DispatchOptions = { onMessage, sendText, seen }
  if (options.logger) dispatchOptions.logger = options.logger

  let closed = false
  const eventDispatcher = new lark.EventDispatcher({
    loggerLevel: lark.LoggerLevel.warn,
  }).register({
    'im.message.receive_v1': (data) => {
      if (closed) return
      const result = dispatchMessageEvent(data, dispatchOptions)
      if (result.task) options.onTask?.(result.task)
    },
  })

  const wsClient = new lark.WSClient({
    appId: credentials.appId,
    appSecret: credentials.appSecret,
    domain: lark.Domain.Feishu,
    loggerLevel: lark.LoggerLevel.warn,
    source: 'mylulu',
    onReady: () => options.logger?.info('飞书长连接已就绪'),
    onError: (error) => options.logger?.error(`飞书长连接失败：${error.name || 'Error'}`),
    onReconnecting: () => options.logger?.warn('飞书长连接正在重连'),
    onReconnected: () => options.logger?.info('飞书长连接已重新连接'),
  })

  return {
    sendText,
    async start() {
      await wsClient.start({ eventDispatcher })
    },
    close() {
      if (closed) return
      closed = true
      wsClient.close()
    },
  }
}
