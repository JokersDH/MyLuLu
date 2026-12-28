import type { Incoming } from '../channels/feishu.js'
import type { ScheduleRecord } from '../schedules/types.js'

export type ConversationChatType = 'p2p' | 'group'

export interface ConversationScope {
  chatId: string
  chatType: ConversationChatType
  threadId?: string
  sourceMessageId?: string
}

export function scopeFromIncoming(message: Incoming): ConversationScope {
  return {
    chatId: message.chatId,
    chatType: message.chatType === 'group' ? 'group' : 'p2p',
    ...(message.threadId ? { threadId: message.threadId } : {}),
    ...(message.messageId ? { sourceMessageId: message.messageId } : {}),
  }
}

export function scopeFromSchedule(record: ScheduleRecord): ConversationScope {
  return {
    chatId: record.chatId,
    chatType: record.chatType === 'group' ? 'group' : 'p2p',
    ...(record.threadId ? { threadId: record.threadId } : {}),
    ...(record.sourceMessageId ? { sourceMessageId: record.sourceMessageId } : {}),
  }
}

export function conversationKey(scope: Pick<ConversationScope, 'chatId' | 'chatType' | 'threadId'>): string {
  if (scope.chatType === 'group') {
    return `group:v2:${scope.chatId}${scope.threadId ? `:thread:${scope.threadId}` : ''}`
  }
  return scope.chatId
}
