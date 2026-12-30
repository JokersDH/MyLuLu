/**
 * C5 source boundary types.
 *
 * This module is deliberately standalone: it does not import the existing Feishu
 * channel or runtime modules, so future team sources and the bot entrypoint can
 * share one small vocabulary without pulling in listeners or credentials.
 *
 * Nothing here stores credentials or raw platform events. `Trigger.raw` is an
 * ephemeral, in-memory escape hatch only; strip it with `triggerForPersistence`
 * before writing a trigger to disk.
 */

export type SourceKind = 'feishu-personal' | 'team-chat'

export type SourceStatus = 'active' | 'disabled'

export type ChatType = 'p2p' | 'group'

/**
 * Proactive-work mode.
 *
 * - `off`: the source admits nothing.
 * - `observe`: allowed triggers are recorded for observation, never executed.
 * - `auto`: allowed triggers may be handled. For a personal source this keeps
 *   today's direct owner handling and yields an `allow` decision. For a team
 *   source it yields `auto` only when `teamAutoAccept` is also explicitly true.
 */
export type TriggerMode = 'off' | 'observe' | 'auto'

/**
 * Chat scope baseline.
 *
 * - `personal`: chats are in scope by default (owner DMs and, with the mention
 *   gate, groups). A non-empty `allowedChatIds` still restricts admission to
 *   the listed chats only.
 * - `allowlist`: only chats listed in `allowedChatIds` are in scope; an empty
 *   list admits no chats.
 *
 * In both scopes, when `allowedChatIds` is non-empty, only those chats (DM or
 * group) are admitted.
 */
export type ChatScope = 'personal' | 'allowlist'

/**
 * Thread -> Ticket subscription state.
 *
 * - `none`: no ticket subscription.
 * - `ticket`: subscribed to `ticketId`.
 * - `muted`: follow-up messages are ignored until the user re-subscribes.
 */
export type ThreadSubscriptionState = 'none' | 'ticket' | 'muted'

export interface TriggerMention {
  /** Platform id resolved from the mention payload; empty when unavailable. */
  id: string
  name?: string
  /** True only for an explicit mention of the bot itself. */
  isBot: boolean
}

/**
 * One normalized inbound event.
 *
 * `eventId` and `messageId` are stable identities for deduplication. Text is
 * intentionally plain and must not be logged or persisted together with raw
 * platform events or credentials.
 */
export interface Trigger {
  sourceId: string
  eventId: string
  messageId: string
  chatId: string
  chatType: ChatType
  threadId?: string
  senderId: string
  text: string
  mentions: TriggerMention[]
  /** True when the bot itself was explicitly mentioned. */
  mentionsBot: boolean
  /** An attachment-only message has empty text but is still actionable. */
  hasAttachments: boolean
  receivedAt?: string
  /**
   * Optional ephemeral diagnostic payload. Adapters in this module never set
   * it; if an integration sets it for in-memory debugging, call
   * `triggerForPersistence` before persisting or logging the trigger.
   */
  raw?: Readonly<Record<string, unknown>>
}

/**
 * Conversation/thread scope and its current ticket subscription.
 * `threadKeyFor` derives the stable lookup key from source + chat + thread.
 */
export interface Thread {
  sourceId: string
  chatId: string
  chatType: ChatType
  threadId?: string
  ticketId?: string
  subscriptionState: ThreadSubscriptionState
  createdAt: string
  updatedAt: string
}

/**
 * Admission policy for one source. Safe defaults live in `policy.ts` factories:
 * no allowed senders or chats by default, owner is required, and team
 * auto-accept (`teamAutoAccept`) is off unless explicitly enabled.
 */
export interface SourcePolicy {
  enabled: boolean
  /**
   * Explicit owner sender id. Admissions fail closed when this is missing or
   * blank, including for team sources, so a team source can never take over
   * without a configured owner.
   */
  ownerSenderId?: string
  /** Additional senders allowed to initiate work. Empty by default; owner is always allowed. */
  allowedSenders: readonly string[]
  chatScope: ChatScope
  /** Chat/group ids in scope. When non-empty, only these chats are admitted in any scope. */
  allowedChatIds: readonly string[]
  triggerMode: TriggerMode
  /** Group chats require an explicit bot mention. DMs are unaffected. */
  mentionOnly: boolean
  /**
   * Explicit opt-in for team auto intake. Only a `team-chat` source with
   * `triggerMode: 'auto'` and this flag set true yields an `auto` decision.
   */
  teamAutoAccept: boolean
}

export interface Source {
  id: string
  kind: SourceKind
  name: string
  status: SourceStatus
  policy: SourcePolicy
  description?: string
}

export type AdmissionDecisionKind = 'allow' | 'ignore' | 'clarify' | 'observe' | 'auto'

export type AdmissionReason =
  | 'source-not-registered'
  | 'source-disabled'
  | 'mode-off'
  | 'owner-not-configured'
  | 'sender-missing'
  | 'sender-not-allowed'
  | 'chat-not-allowed'
  | 'mention-required'
  | 'empty-content'
  | 'observe-mode'
  | 'team-auto-disabled'
  | 'team-auto'
  | 'personal-owner'
  | 'personal-allowed-sender'

/**
 * Policy evaluation result.
 *
 * - `allow`: personal handling may proceed (existing owner behavior).
 * - `auto`: team auto intake may proceed (only with explicit opt-in).
 * - `observe`: record the trigger, do not execute or reply.
 * - `clarify`: ask the sender for an actionable instruction; do not execute.
 * - `ignore`: drop the trigger.
 */
export interface AdmissionDecision {
  decision: AdmissionDecisionKind
  reason: AdmissionReason
  sourceId: string
  triggerId: string
  /** True only for `allow` and `auto`. */
  admitted: boolean
  /** True only for `auto`; never true for personal or observe decisions. */
  autoAccept: boolean
  /** True when the trigger should be kept as an observation/audit record. */
  shouldRecord: boolean
  /** Non-sensitive explanation for logs; never contains message text. */
  explanation: string
}

/** Stable lookup key for a chat/thread. Mirrors the existing session key shape. */
export function threadKeyFor(thread: Pick<Thread, 'sourceId' | 'chatId' | 'threadId'>): string {
  const base = `${thread.sourceId}:${thread.chatId}`
  return thread.threadId ? `${base}:thread:${thread.threadId}` : base
}

/** Create an unsubscribed thread record for a trigger, preserving its source/chat/thread. */
export function createThreadFromTrigger(trigger: Trigger, now: string): Thread {
  return {
    sourceId: trigger.sourceId,
    chatId: trigger.chatId,
    chatType: trigger.chatType,
    ...(trigger.threadId ? { threadId: trigger.threadId } : {}),
    subscriptionState: 'none',
    createdAt: now,
    updatedAt: now,
  }
}

/**
 * Copy a trigger without its ephemeral `raw` payload. Persistence and logging
 * layers should store only this projection.
 */
export function triggerForPersistence(trigger: Trigger): Trigger {
  const { raw: _raw, ...persisted } = trigger
  return persisted
}
