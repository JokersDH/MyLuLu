import { createDefaultPersonalSourcePolicy } from './policy.js'
import type {
  ChatType,
  Source,
  SourcePolicy,
  Trigger,
  TriggerMention,
} from './types.js'

/** Default id for the personal Feishu source. */
export const FEISHU_PERSONAL_SOURCE_ID = 'feishu-personal'

/**
 * Structural subset of the Feishu mention payload. Both raw SDK mentions
 * (`id: { open_id, ... }`) and already-normalized mentions are accepted.
 */
export interface FeishuMentionIdLike {
  open_id?: string
  user_id?: string
  union_id?: string
  [key: string]: unknown
}

export interface FeishuMentionLike {
  key?: string
  name?: string
  isBot?: boolean
  id?: string | FeishuMentionIdLike
  [key: string]: unknown
}

/**
 * Incoming-like shape compatible with the existing personal Feishu channel,
 * plus the sender id and mention payload needed for owner/mention admission.
 *
 * This is intentionally structural: C5 does not import the Feishu channel or
 * SDK. Extra properties (raw events, credentials) are ignored by the adapter.
 */
export interface FeishuIncomingLike {
  chatId: string
  /** Existing `Incoming` leaves this undefined for private chats; `p2p` is also accepted. */
  chatType?: 'p2p' | 'group'
  messageId: string
  senderId?: string
  mentions?: readonly unknown[]
  text: string
  threadId?: string
  attachments?: readonly unknown[]
  hasAttachments?: boolean
}

export interface FeishuTriggerAdapterOptions {
  /** Source id stamped on the trigger. Defaults to `FEISHU_PERSONAL_SOURCE_ID`. */
  sourceId?: string
  /** Bot open_id used to recognize an explicit mention of MyLuLu. */
  botOpenId?: string
  /** Stable event id; defaults to the message id (message events are 1:1 with triggers today). */
  eventId?: string
  /**
   * Set true when an upstream parser (for example the existing personal
   * group-message parser) already guaranteed a bot mention. Preserves the
   * existing personal group behavior for Incoming records without mentions.
   */
  mentionAlreadyFiltered?: boolean
  /** Optional ISO timestamp for audit ordering. */
  receivedAt?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function mentionId(mention: Record<string, unknown>): string {
  const id = mention.id
  if (typeof id === 'string') return id.trim()
  if (isRecord(id)) {
    for (const key of ['open_id', 'user_id', 'union_id'] as const) {
      const value = id[key]
      if (typeof value === 'string' && value.trim()) return value.trim()
    }
  }
  return ''
}

function normalizeMentions(mentions: readonly unknown[], botOpenId: string): TriggerMention[] {
  const normalized: TriggerMention[] = []
  for (const mention of mentions) {
    if (!isRecord(mention)) continue
    const id = mentionId(mention)
    const name = typeof mention.name === 'string' && mention.name.trim() ? mention.name : undefined
    if (!id && !name) continue
    const isBot = mention.isBot === true || (botOpenId.length > 0 && id === botOpenId)
    normalized.push({ id, ...(name ? { name } : {}), isBot })
  }
  return normalized
}

/**
 * Convert one existing personal Feishu Incoming-like message into the C5
 * Trigger shape. Pure and synchronous: no network, no SDK, no raw event kept.
 * Attachment-only messages become triggers with empty text and
 * `hasAttachments: true`, preserving today's attachment behavior.
 */
export function triggerFromFeishuIncoming(
  incoming: FeishuIncomingLike,
  options: FeishuTriggerAdapterOptions = {},
): Trigger {
  const botOpenId = options.botOpenId?.trim() ?? ''
  const mentions = normalizeMentions(incoming.mentions ?? [], botOpenId)
  const chatType: ChatType = incoming.chatType === 'group' ? 'group' : 'p2p'
  const mentionsBot =
    mentions.some((mention) => mention.isBot) ||
    (chatType === 'group' && options.mentionAlreadyFiltered === true)
  const threadId =
    typeof incoming.threadId === 'string' && incoming.threadId.trim()
      ? incoming.threadId.trim()
      : undefined
  const senderId = typeof incoming.senderId === 'string' ? incoming.senderId.trim() : ''
  const eventId = options.eventId?.trim() || incoming.messageId
  const receivedAt = options.receivedAt?.trim()
  const hasAttachments =
    incoming.hasAttachments === true ||
    (Array.isArray(incoming.attachments) && incoming.attachments.length > 0)

  return {
    sourceId: options.sourceId?.trim() || FEISHU_PERSONAL_SOURCE_ID,
    eventId,
    messageId: incoming.messageId,
    chatId: incoming.chatId,
    chatType,
    ...(threadId ? { threadId } : {}),
    senderId,
    text: incoming.text,
    mentions,
    mentionsBot,
    hasAttachments,
    ...(receivedAt ? { receivedAt } : {}),
  }
}

export interface FeishuPersonalSourceOptions {
  id?: string
  name?: string
  ownerSenderId?: string
  /** Explicit overrides for the default personal policy. */
  policy?: Partial<SourcePolicy>
}

/**
 * Feishu personal Source descriptor. Defaults preserve personal behavior:
 * owner-only, personal chat scope, group mentions required, team auto-accept
 * off. Without `ownerSenderId` the source is active but admissions fail closed
 * (`owner-not-configured`), so callers must configure the owner open_id when
 * wiring this into the bot entrypoint.
 */
export function createFeishuPersonalSource(options: FeishuPersonalSourceOptions = {}): Source {
  const policy = createDefaultPersonalSourcePolicy(options.ownerSenderId, options.policy)
  return {
    id: options.id ?? FEISHU_PERSONAL_SOURCE_ID,
    kind: 'feishu-personal',
    name: options.name ?? 'Feishu Personal',
    status: policy.enabled ? 'active' : 'disabled',
    policy,
  }
}
