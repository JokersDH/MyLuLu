import { DshError, type Ask } from '../agents/dsh/index.js'
import type {
  ChannelLogger,
  Incoming,
  IncomingHandler,
  SendText,
} from '../channels/feishu.js'
import { SessionFileError, type Sessions } from './session.js'

export const ECHO_REPLY = '收到你的消息啦！'
export const NEW_CHAT_COMMAND = '/new'
export const NEW_CHAT_REPLY = '已开启新对话'

export function createEchoHandler(): IncomingHandler {
  return async (message, sendText) => {
    await sendText(message.chatId, ECHO_REPLY)
  }
}

export interface DshRuntimeDeps {
  ask: Ask
  sessions: Sessions
  logger?: ChannelLogger
}

const RETRY_OR_NEW =
  '这轮没有拿到有效回答，请稍后重试；如果持续失败，请发送 /new 后重试。'

function dshFailureReply(error: unknown): string {
  if (!(error instanceof DshError)) return RETRY_OR_NEW

  switch (error.kind) {
    case 'timeout':
      return '这次回答超时了，请重试；如果持续失败，请发送 /new 后重试。'
    case 'spawn':
      return '无法启动本机 DSH，请检查本机安装和 mylulu-bot 配置后重试。'
    case 'missing-session':
    case 'session-mismatch':
      return 'DSH 会话状态异常，请发送 /new 后重试。'
    case 'missing-final':
    case 'empty-final':
    case 'protocol':
    case 'error-event':
    case 'exit':
      return RETRY_OR_NEW
  }
}

function sessionReadFailureReply(error: unknown): string {
  if (error instanceof SessionFileError) return error.message
  return '读取会话记录失败，本轮没有调用 DSH。请检查会话文件后重试。'
}

function sessionClearFailureReply(error: unknown): string {
  if (error instanceof SessionFileError) return `清除会话记录失败。${error.message}`
  return '清除会话记录失败，旧会话可能仍在；请稍后重试 /new。'
}

function sessionSaveFailureReply(): string {
  return '保存会话记录失败，本轮回答未发送。续聊可能仍沿用旧对话，请检查会话文件后重试。'
}

function safeErrorLabel(error: unknown): string {
  if (error instanceof DshError) {
    return error.code ? `DshError:${error.kind}:${error.code}` : `DshError:${error.kind}`
  }
  if (error instanceof SessionFileError) return 'SessionFileError'
  if (error instanceof Error) return error.name || 'Error'
  return typeof error
}

class ChatQueue {
  private readonly tails = new Map<string, Promise<void>>()

  enqueue(chatId: string, work: () => Promise<void>): Promise<void> {
    const previous = this.tails.get(chatId) ?? Promise.resolve()
    const current = previous.then(work, work)
    this.tails.set(chatId, current)
    const release = (): void => {
      if (this.tails.get(chatId) === current) this.tails.delete(chatId)
    }
    void current.then(release, release)
    return current
  }
}

async function handleDshMessage(
  message: Incoming,
  sendText: SendText,
  deps: DshRuntimeDeps,
): Promise<void> {
  const { chatId } = message

  if (message.text.trim() === NEW_CHAT_COMMAND) {
    try {
      await deps.sessions.clear(chatId)
    } catch (error) {
      deps.logger?.error(`清除会话记录失败：${safeErrorLabel(error)}`)
      await sendText(chatId, sessionClearFailureReply(error))
      return
    }
    await sendText(chatId, NEW_CHAT_REPLY)
    return
  }

  let existingSessionId: string | undefined
  try {
    existingSessionId = await deps.sessions.get(chatId)
  } catch (error) {
    deps.logger?.error(`读取会话记录失败：${safeErrorLabel(error)}`)
    await sendText(chatId, sessionReadFailureReply(error))
    return
  }

  let result
  try {
    result = await deps.ask(message.text, existingSessionId)
  } catch (error) {
    deps.logger?.warn(`DSH 调用失败：${safeErrorLabel(error)}`)
    await sendText(chatId, dshFailureReply(error))
    return
  }

  try {
    await deps.sessions.set(chatId, result.sessionId)
  } catch (error) {
    deps.logger?.error(`保存会话记录失败：${safeErrorLabel(error)}`)
    await sendText(chatId, sessionSaveFailureReply())
    return
  }

  await sendText(chatId, result.text)
}

export function createDshHandler(
  deps: DshRuntimeDeps,
): (message: Incoming, sendText: SendText) => Promise<void> {
  const queue = new ChatQueue()
  return (message, sendText) => queue.enqueue(message.chatId, () =>
    handleDshMessage(message, sendText, deps),
  )
}
