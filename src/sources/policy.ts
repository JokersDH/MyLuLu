import type {
  AdmissionDecision,
  AdmissionDecisionKind,
  AdmissionReason,
  Source,
  SourceKind,
  SourcePolicy,
  SourceStatus,
  Trigger,
} from './types.js'

/**
 * Fail-closed baseline policy: disabled, off, no trusted senders, no chats, and
 * team auto-accept off. Personal/team factories below opt into only what the
 * current personal mode needs.
 */
export function createDefaultSourcePolicy(overrides: Partial<SourcePolicy> = {}): SourcePolicy {
  return {
    enabled: false,
    allowedSenders: [],
    chatScope: 'allowlist',
    allowedChatIds: [],
    triggerMode: 'off',
    mentionOnly: true,
    teamAutoAccept: false,
    ...overrides,
  }
}

/**
 * Default personal Feishu policy.
 *
 * It keeps existing personal behavior for the configured owner: owner DMs are
 * admitted, owner group messages require an explicit bot mention, and no one
 * else is trusted. `triggerMode: 'auto'` is the existing direct-handling mode
 * for personal sources; it never yields an `auto` decision and never enables
 * team auto intake (`teamAutoAccept` stays false). Without `ownerSenderId`
 * every admission fails closed with `owner-not-configured`.
 */
export function createDefaultPersonalSourcePolicy(
  ownerSenderId?: string,
  overrides: Partial<SourcePolicy> = {},
): SourcePolicy {
  const owner = ownerSenderId?.trim()
  const policy = createDefaultSourcePolicy({
    enabled: true,
    chatScope: 'personal',
    triggerMode: 'auto',
    mentionOnly: true,
    teamAutoAccept: false,
    ...overrides,
  })
  if (owner && overrides.ownerSenderId === undefined) {
    return { ...policy, ownerSenderId: owner }
  }
  return policy
}

/**
 * Default team policy: disabled, off, allowlist chat scope with no chats, no
 * owner, and team auto-accept off. A team source is only a reserved data
 * structure in C5; it cannot auto-accept work unless the caller explicitly
 * enables the source, configures an owner and chats/senders, and sets
 * `teamAutoAccept: true`.
 */
export function createDefaultTeamSourcePolicy(overrides: Partial<SourcePolicy> = {}): SourcePolicy {
  return createDefaultSourcePolicy({
    enabled: false,
    chatScope: 'allowlist',
    triggerMode: 'off',
    mentionOnly: true,
    teamAutoAccept: false,
    ...overrides,
  })
}

export interface TeamChatSourceOptions {
  id: string
  name?: string
  policy?: Partial<SourcePolicy>
  description?: string
}

/**
 * Reserved team chat source descriptor. C5 provides no listener/runtime for
 * this source; it exists so a future implementation can register it with the
 * same admission contract. Defaults to disabled/off.
 */
export function createTeamChatSource(options: TeamChatSourceOptions): Source {
  const policy = createDefaultTeamSourcePolicy(options.policy)
  return {
    id: options.id,
    kind: 'team-chat',
    name: options.name ?? options.id,
    status: policy.enabled ? 'active' : 'disabled',
    policy,
    ...(options.description ? { description: options.description } : {}),
  }
}

export interface AdmissionContext {
  /**
   * Source kind. Defaults to `team-chat`, the fail-closed choice: a policy
   * evaluated without context can never produce a personal `allow`, and still
   * cannot produce `auto` without explicit `teamAutoAccept`.
   */
  sourceKind?: SourceKind
  /** Source status. Defaults to `active`. */
  sourceStatus?: SourceStatus
}

/** True when the trigger explicitly mentions the bot (flag or normalized mention). */
export function isBotMentioned(trigger: Trigger): boolean {
  return trigger.mentionsBot || trigger.mentions.some((mention) => mention.isBot)
}

function normalizedId(value: string | undefined): string {
  return typeof value === 'string' ? value.trim() : ''
}

function hasActionableContent(trigger: Trigger): boolean {
  return trigger.text.trim().length > 0 || trigger.hasAttachments
}

function chatInScope(trigger: Trigger, policy: SourcePolicy): boolean {
  const chatId = trigger.chatId.trim()
  if (!chatId) return false
  const allowedChatIds = policy.allowedChatIds.map((id) => id.trim()).filter(Boolean)
  // A non-empty allowedChatIds is always a hard restriction, regardless of scope.
  if (allowedChatIds.length > 0) return allowedChatIds.includes(chatId)
  return policy.chatScope === 'personal'
}

function decisionFor(
  trigger: Trigger,
  decision: AdmissionDecisionKind,
  reason: AdmissionReason,
  explanation: string,
): AdmissionDecision {
  return {
    decision,
    reason,
    sourceId: trigger.sourceId,
    triggerId: trigger.eventId || trigger.messageId,
    admitted: decision === 'allow' || decision === 'auto',
    autoAccept: decision === 'auto',
    shouldRecord: decision !== 'ignore',
    explanation,
  }
}

/**
 * Pure admission evaluation for one trigger under one source policy.
 *
 * Gate order: source enabled -> mode not off -> owner configured -> sender
 * allowed -> chat scope -> group mention -> mode disposition -> content check.
 * Sender/chat/mention gates run before observe/auto so observe mode never
 * records disallowed senders or out-of-scope chats, and mention requirements
 * cannot be bypassed by switching modes.
 */
export function evaluatePolicy(
  trigger: Trigger,
  policy: SourcePolicy,
  context: AdmissionContext = {},
): AdmissionDecision {
  const sourceKind = context.sourceKind ?? 'team-chat'
  const sourceStatus = context.sourceStatus ?? 'active'

  if (sourceStatus !== 'active' || !policy.enabled) {
    return decisionFor(trigger, 'ignore', 'source-disabled', 'source is disabled')
  }
  if (policy.triggerMode === 'off') {
    return decisionFor(trigger, 'ignore', 'mode-off', 'triggerMode is off')
  }

  const ownerSenderId = normalizedId(policy.ownerSenderId)
  if (!ownerSenderId) {
    return decisionFor(
      trigger,
      'ignore',
      'owner-not-configured',
      'ownerSenderId is not configured; admissions fail closed and team takeover is blocked',
    )
  }

  const senderId = normalizedId(trigger.senderId)
  if (!senderId) {
    return decisionFor(trigger, 'ignore', 'sender-missing', 'trigger has no sender id')
  }
  const isOwner = senderId === ownerSenderId
  const allowedSenders = policy.allowedSenders.map((id) => id.trim()).filter(Boolean)
  if (!isOwner && !allowedSenders.includes(senderId)) {
    return decisionFor(
      trigger,
      'ignore',
      'sender-not-allowed',
      'sender is not the owner or an allowed sender',
    )
  }

  if (!chatInScope(trigger, policy)) {
    return decisionFor(trigger, 'ignore', 'chat-not-allowed', 'chat is outside the source chat scope')
  }

  if (trigger.chatType === 'group' && policy.mentionOnly && !isBotMentioned(trigger)) {
    return decisionFor(trigger, 'ignore', 'mention-required', 'group message must mention the bot')
  }

  if (policy.triggerMode === 'observe') {
    return decisionFor(
      trigger,
      'observe',
      'observe-mode',
      'trigger is recorded only; observe mode does not execute',
    )
  }

  // triggerMode === 'auto'
  if (sourceKind === 'team-chat') {
    if (!policy.teamAutoAccept) {
      return decisionFor(
        trigger,
        'observe',
        'team-auto-disabled',
        'team auto-accept is not explicitly enabled; trigger is recorded only',
      )
    }
    if (!hasActionableContent(trigger)) {
      return decisionFor(
        trigger,
        'clarify',
        'empty-content',
        'trigger has no text or attachments to act on',
      )
    }
    return decisionFor(trigger, 'auto', 'team-auto', 'team auto-accept is explicitly enabled')
  }

  // Personal source: preserve existing direct handling; never auto team intake.
  if (!hasActionableContent(trigger)) {
    return decisionFor(
      trigger,
      'clarify',
      'empty-content',
      'trigger has no text or attachments to act on',
    )
  }
  return decisionFor(
    trigger,
    'allow',
    isOwner ? 'personal-owner' : 'personal-allowed-sender',
    isOwner ? 'owner message admitted in personal mode' : 'allowed sender admitted in personal mode',
  )
}

/**
 * Small in-memory registry for C5 wiring and tests. Admission looks up the
 * source by `trigger.sourceId` and evaluates with the source's own kind/status.
 * C5 does not persist policies or start any listener.
 */
export class SourceRegistry {
  readonly #sources = new Map<string, Source>()

  constructor(sources: readonly Source[] = []) {
    for (const source of sources) this.register(source)
  }

  register(source: Source): void {
    if (!source.id.trim()) throw new Error('source id must not be empty')
    if (this.#sources.has(source.id)) throw new Error(`source already registered: ${source.id}`)
    this.#sources.set(source.id, source)
  }

  get(sourceId: string): Source | undefined {
    return this.#sources.get(sourceId)
  }

  has(sourceId: string): boolean {
    return this.#sources.has(sourceId)
  }

  /** Snapshot ordered by id for deterministic listings/tests. */
  list(): Source[] {
    return [...this.#sources.values()].sort((left, right) => left.id.localeCompare(right.id))
  }

  admit(trigger: Trigger): AdmissionDecision {
    const source = this.#sources.get(trigger.sourceId)
    if (!source) {
      return decisionFor(trigger, 'ignore', 'source-not-registered', 'source is not registered')
    }
    return evaluatePolicy(trigger, source.policy, {
      sourceKind: source.kind,
      sourceStatus: source.status,
    })
  }
}
