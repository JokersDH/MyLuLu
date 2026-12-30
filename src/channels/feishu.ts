import * as lark from '@larksuiteoapi/node-sdk'
import path from 'node:path'

import { resolveBotHome, type FeishuCredentials } from '../config.js'
import {
  AttachmentError,
  DEFAULT_MAX_ATTACHMENT_BYTES,
  downloadAttachment,
  type FeishuMessageResourceApi,
  type IncomingAttachment,
  type StoredAttachment,
} from '../attachments/store.js'

export interface Incoming {
  chatId: string
  messageId: string
  text: string
  attachments?: StoredAttachment[]
  chatType?: 'group'
  threadId?: string
  senderId?: string
}

export type SendText = (chatId: string, text: string) => Promise<void>
export type CardContent = Record<string, unknown>
export type SendCard = (chatId: string, card: CardContent) => Promise<string>
export type UpdateCard = (messageId: string, card: CardContent) => Promise<void>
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

export interface FeishuCardSendRequest {
  params: { receive_id_type: 'chat_id' }
  data: {
    receive_id: string
    msg_type: 'interactive'
    content: string
  }
}

export interface FeishuCardPatchRequest {
  path: { message_id: string }
  data: { content: string }
}

export interface FeishuCardCreateResponse extends FeishuSendResponse {
  data?: { message_id?: string }
}

export interface FeishuCardApi {
  im: {
    message: {
      create(payload: FeishuCardSendRequest): Promise<FeishuCardCreateResponse>
      patch(payload: FeishuCardPatchRequest): Promise<FeishuSendResponse>
    }
  }
}

export interface FeishuCardSender {
  sendCard: SendCard
  updateCard: UpdateCard
}

export interface FeishuReplyRequest {
  path: { message_id: string }
  data: {
    msg_type: 'text' | 'interactive'
    content: string
    reply_in_thread: boolean
  }
}

export interface FeishuReplyResponse extends FeishuSendResponse {
  data?: { message_id?: string }
}

export interface FeishuReplyApi {
  im: {
    message: {
      reply(payload: FeishuReplyRequest): Promise<FeishuReplyResponse>
    }
  }
}

export interface FeishuReplySender {
  replyText(messageId: string, text: string, replyInThread: boolean): Promise<void>
  replyCard(messageId: string, card: CardContent, replyInThread: boolean): Promise<string>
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

export function createFeishuCardSender(api: FeishuCardApi): FeishuCardSender {
  return {
    async sendCard(chatId, card) {
      const response = await api.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: chatId,
          msg_type: 'interactive',
          content: JSON.stringify(card),
        },
      })
      if (response.code !== 0) throw new FeishuApiError(response.code)
      const messageId = response.data?.message_id
      if (typeof messageId !== 'string' || !messageId.trim()) {
        throw new FeishuApiError(undefined)
      }
      return messageId
    },
    async updateCard(messageId, card) {
      const response = await api.im.message.patch({
        path: { message_id: messageId },
        data: { content: JSON.stringify(card) },
      })
      if (response.code !== 0) throw new FeishuApiError(response.code)
    },
  }
}

export function createFeishuReplySender(api: FeishuReplyApi): FeishuReplySender {
  return {
    async replyText(messageId, text, replyInThread) {
      const response = await api.im.message.reply({
        path: { message_id: messageId },
        data: {
          msg_type: 'text',
          content: JSON.stringify({ text }),
          reply_in_thread: replyInThread,
        },
      })
      if (response.code !== 0) throw new FeishuApiError(response.code)
    },
    async replyCard(messageId, card, replyInThread) {
      const response = await api.im.message.reply({
        path: { message_id: messageId },
        data: {
          msg_type: 'interactive',
          content: JSON.stringify(card),
          reply_in_thread: replyInThread,
        },
      })
      if (response.code !== 0) throw new FeishuApiError(response.code)
      const createdId = response.data?.message_id
      if (typeof createdId !== 'string' || !createdId.trim()) {
        throw new FeishuApiError(undefined)
      }
      return createdId
    },
  }
}

export type IgnoredReason =
  | 'malformed'
  | 'not-private'
  | 'not-text'
  | 'not-user'
  | 'not-mentioned'
  | 'empty'

export type ParsedMessage =
  | { accepted: true; message: Incoming; attachments?: IncomingAttachment[] }
  | { accepted: false; reason: IgnoredReason }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

export function parseMessageEvent(
  event: unknown,
  options: { botOpenId?: string } = {},
): ParsedMessage {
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
  if (message.chat_type !== 'p2p' && message.chat_type !== 'group') {
    return { accepted: false, reason: 'not-private' }
  }
  const isGroup = message.chat_type === 'group'
  const botMentionKeys: string[] = []
  if (isGroup) {
    if (!options.botOpenId || !Array.isArray(message.mentions)) {
      return { accepted: false, reason: 'not-mentioned' }
    }
    for (const mention of message.mentions) {
      if (!isRecord(mention) || !isRecord(mention.id)) continue
      if (
        mention.key !== '@_all' &&
        typeof mention.key === 'string' &&
        mention.id.open_id === options.botOpenId
      ) {
        botMentionKeys.push(mention.key)
      }
    }
    if (botMentionKeys.length === 0) {
      return { accepted: false, reason: 'not-mentioned' }
    }
  }
  if (
    message.message_type !== 'text' &&
    message.message_type !== 'image' &&
    message.message_type !== 'file'
  ) {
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

  const base: Incoming = {
    chatId: message.chat_id,
    messageId: message.message_id,
    text: '',
  }
  if (isRecord(sender.sender_id) && typeof sender.sender_id.open_id === 'string') {
    base.senderId = sender.sender_id.open_id
  }
  if (isGroup) {
    base.chatType = 'group'
    if (typeof message.thread_id === 'string' && message.thread_id.trim()) {
      base.threadId = message.thread_id
    }
  }
  if (message.message_type === 'text') {
    if (!isRecord(content) || typeof content.text !== 'string') {
      return { accepted: false, reason: 'malformed' }
    }
    let text = content.text
    if (isGroup) {
      for (const key of botMentionKeys) text = text.replaceAll(key, '')
      text = text.trim()
    }
    if (!text.trim()) {
      return { accepted: false, reason: 'empty' }
    }
    return {
      accepted: true,
      message: { ...base, text },
    }
  }

  if (!isRecord(content)) return { accepted: false, reason: 'malformed' }
  if (message.message_type === 'image') {
    if (typeof content.image_key !== 'string' || !content.image_key.trim()) {
      return { accepted: false, reason: 'malformed' }
    }
    return {
      accepted: true,
      message: base,
      attachments: [{ kind: 'image', fileKey: content.image_key }],
    }
  }

  if (typeof content.file_key !== 'string' || !content.file_key.trim()) {
    return { accepted: false, reason: 'malformed' }
  }
  if (content.file_name !== undefined && typeof content.file_name !== 'string') {
    return { accepted: false, reason: 'malformed' }
  }
  return {
    accepted: true,
    message: base,
    attachments: [
      {
        kind: 'file',
        fileKey: content.file_key,
        ...(typeof content.file_name === 'string' ? { fileName: content.file_name } : {}),
      },
    ],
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

export class MessageOrderQueue {
  private readonly tails = new Map<string, Promise<void>>()

  enqueue(key: string, work: () => Promise<void>): Promise<void> {
    const previous = this.tails.get(key) ?? Promise.resolve()
    const current = previous.then(work, work)
    this.tails.set(key, current)
    const release = (): void => {
      if (this.tails.get(key) === current) this.tails.delete(key)
    }
    void current.then(release, release)
    return current
  }
}

export interface DispatchOptions {
  onMessage: IncomingHandler
  sendText: SendText
  seen: RecentMessageIds
  orderQueue?: MessageOrderQueue
  botOpenId?: string
  replyText?: (
    messageId: string,
    text: string,
    replyInThread: boolean,
  ) => Promise<void>
  downloadAttachment?: (
    messageId: string,
    attachment: IncomingAttachment,
  ) => Promise<StoredAttachment>
  logger?: ChannelLogger
  onError?: (error: unknown) => void
}

export interface DispatchResult {
  accepted: boolean
  message?: Incoming
  task?: Promise<void>
}

function errorLabel(error: unknown): string {
  if (error instanceof AttachmentError) {
    return `AttachmentError:${error.code}`
  }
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
  const parsed = parseMessageEvent(
    event,
    options.botOpenId ? { botOpenId: options.botOpenId } : {},
  )
  if (!parsed.accepted) {
    options.logger?.info(`忽略飞书消息：${parsed.reason}`)
    return { accepted: false }
  }
  if (!options.seen.accept(parsed.message.messageId)) {
    options.logger?.info('忽略飞书消息：duplicate')
    return { accepted: false }
  }

  const group = parsed.message.chatType === 'group'
  options.logger?.info(
    group
      ? parsed.attachments?.length
        ? '收到飞书群聊附件提及'
        : '收到飞书群聊提及消息'
      : parsed.attachments?.length
        ? '收到飞书私聊附件消息'
        : '收到飞书私聊文字消息',
  )
  let deliverText = options.sendText
  if (group && options.replyText) {
    const replyText = options.replyText
    const messageId = parsed.message.messageId
    const replyInThread = Boolean(parsed.message.threadId)
    deliverText = async (_chatId, text) => {
      await replyText(messageId, text, replyInThread)
    }
  }
  const processMessage = (): Promise<void> =>
    Promise.resolve()
      .then(async () => {
        let message = parsed.message
        if (parsed.attachments?.length) {
          try {
            if (!options.downloadAttachment) {
              throw new AttachmentError('download', '附件处理未启用。')
            }
            const stored: StoredAttachment[] = []
            for (const attachment of parsed.attachments) {
              stored.push(
                await options.downloadAttachment(message.messageId, attachment),
              )
            }
            message = {
              ...message,
              text: message.text.trim() || '请查看我发送的附件。',
              attachments: stored,
            }
          } catch (error) {
            if (error instanceof AttachmentError) {
              options.logger?.warn(`附件处理失败：${errorLabel(error)}`)
              await deliverText(message.chatId, `附件处理失败：${error.message}`)
              return
            }
            throw error
          }
        }
        await options.onMessage(message, deliverText)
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
  const orderKey = parsed.message.threadId
    ? `${parsed.message.chatId}:thread:${parsed.message.threadId}`
    : parsed.message.chatId
  const task = options.orderQueue
    ? options.orderQueue.enqueue(orderKey, processMessage)
    : processMessage()

  return { accepted: true, message: parsed.message, task }
}

export interface FeishuChannel {
  sendText: SendText
  sendCard?: SendCard
  updateCard?: UpdateCard
  replyText?: (messageId: string, text: string, replyInThread: boolean) => Promise<void>
  replyCard?: (messageId: string, card: CardContent, replyInThread: boolean) => Promise<string>
  start(): Promise<void>
  close(): void
}

export interface FeishuChannelOptions {
  logger?: ChannelLogger
  dedupe?: RecentMessageIds
  onTask?: (task: Promise<void>) => void
  onCardAction?: (data: unknown) => Promise<unknown> | unknown
  attachmentRoot?: string
  attachmentMaxBytes?: number
  botOpenId?: string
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
  const cardSender = createFeishuCardSender(client as unknown as FeishuCardApi)
  const replySender = createFeishuReplySender(client as unknown as FeishuReplyApi)
  const seen = options.dedupe ?? new RecentMessageIds()
  const orderQueue = new MessageOrderQueue()
  const dispatchOptions: DispatchOptions = { onMessage, sendText, seen, orderQueue }
  if (options.logger) dispatchOptions.logger = options.logger
  if (options.botOpenId) dispatchOptions.botOpenId = options.botOpenId
  dispatchOptions.replyText = replySender.replyText
  const attachmentRoot =
    options.attachmentRoot ?? path.join(resolveBotHome(process.env), 'inbox')
  const attachmentMaxBytes = options.attachmentMaxBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES
  const resourceApi = client as unknown as FeishuMessageResourceApi
  dispatchOptions.downloadAttachment = (messageId, attachment) =>
    downloadAttachment(resourceApi, attachmentRoot, messageId, attachment, attachmentMaxBytes)

  let closed = false
  const eventDispatcher = new lark.EventDispatcher({
    loggerLevel: lark.LoggerLevel.warn,
  })
  eventDispatcher.register({
    'im.message.receive_v1': (data) => {
      if (closed) return
      const result = dispatchMessageEvent(data, dispatchOptions)
      if (result.task) options.onTask?.(result.task)
    },
    'card.action.trigger': async (data: unknown) => {
      if (closed || !options.onCardAction) return {}
      try {
        return await options.onCardAction(data)
      } catch {
        options.logger?.warn('处理任务卡片回调失败')
        return {}
      }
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
    sendCard: cardSender.sendCard,
    updateCard: cardSender.updateCard,
    replyText: replySender.replyText,
    replyCard: replySender.replyCard,
    async start() {
      if (!dispatchOptions.botOpenId) {
        try {
          const info = await client.request<{ bot?: { open_id?: string } }>({
            method: 'GET',
            url: '/open-apis/bot/v3/info',
          })
          const openId = info?.bot?.open_id
          if (typeof openId === 'string' && openId.trim()) {
            dispatchOptions.botOpenId = openId
          }
        } catch {
          options.logger?.warn('获取机器人身份失败，群聊消息将被忽略')
        }
      }
      await wsClient.start({ eventDispatcher })
    },
    close() {
      if (closed) return
      closed = true
      wsClient.close()
    },
  }
}
