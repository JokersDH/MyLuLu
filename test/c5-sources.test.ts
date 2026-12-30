import assert from 'node:assert/strict'
import test from 'node:test'

import {
  FEISHU_PERSONAL_SOURCE_ID,
  SourceRegistry,
  createDefaultPersonalSourcePolicy,
  createDefaultSourcePolicy,
  createDefaultTeamSourcePolicy,
  createFeishuPersonalSource,
  createTeamChatSource,
  createThreadFromTrigger,
  evaluatePolicy,
  threadKeyFor,
  triggerForPersistence,
  triggerFromFeishuIncoming,
  type FeishuIncomingLike,
  type SourcePolicy,
  type Trigger,
} from '../src/sources/index.js'

const OWNER = 'ou_owner'
const BOT = 'ou_bot'
const TEAMMATE = 'ou_teammate'
const STRANGER = 'ou_stranger'

function personalTrigger(overrides: Partial<Trigger> = {}): Trigger {
  return {
    sourceId: FEISHU_PERSONAL_SOURCE_ID,
    eventId: 'om_1',
    messageId: 'om_1',
    chatId: 'oc_dm',
    chatType: 'p2p',
    senderId: OWNER,
    text: '列出 Desktop 下的目录',
    mentions: [],
    mentionsBot: false,
    hasAttachments: false,
    ...overrides,
  }
}

function groupTrigger(overrides: Partial<Trigger> = {}): Trigger {
  return personalTrigger({
    eventId: 'om_group_1',
    messageId: 'om_group_1',
    chatId: 'oc_group',
    chatType: 'group',
    text: '检查项目',
    mentions: [{ id: BOT, name: 'MyLuLu', isBot: true }],
    mentionsBot: true,
    ...overrides,
  })
}

function teamPolicy(overrides: Partial<SourcePolicy> = {}): SourcePolicy {
  return createDefaultTeamSourcePolicy({
    enabled: true,
    ownerSenderId: OWNER,
    allowedSenders: [TEAMMATE],
    chatScope: 'allowlist',
    allowedChatIds: ['oc_team'],
    triggerMode: 'auto',
    mentionOnly: true,
    teamAutoAccept: true,
    ...overrides,
  })
}

test('C5 feishu adapter normalizes Incoming-like events and drops raw payloads', () => {
  const direct = triggerFromFeishuIncoming({
    chatId: 'oc_dm',
    messageId: 'om_1',
    senderId: OWNER,
    text: '列出 Desktop 下的目录',
  })
  assert.deepEqual(direct, {
    sourceId: FEISHU_PERSONAL_SOURCE_ID,
    eventId: 'om_1',
    messageId: 'om_1',
    chatId: 'oc_dm',
    chatType: 'p2p',
    senderId: OWNER,
    text: '列出 Desktop 下的目录',
    mentions: [],
    mentionsBot: false,
    hasAttachments: false,
  })
  assert.equal('raw' in direct, false)
  assert.equal('threadId' in direct, false)

  const threaded = triggerFromFeishuIncoming(
    {
      chatId: 'oc_group',
      chatType: 'group',
      messageId: 'om_2',
      senderId: OWNER,
      text: '检查项目',
      threadId: 'omt_9',
      mentions: [
        { key: '@_user_1', id: { open_id: BOT }, name: 'MyLuLu' },
        { key: '@_user_2', id: { open_id: 'ou_other' }, name: 'Bob' },
      ],
    },
    { botOpenId: BOT, eventId: 'evt_2', receivedAt: '2026-12-30T00:00:00.000Z' },
  )
  assert.deepEqual(threaded.mentions, [
    { id: BOT, name: 'MyLuLu', isBot: true },
    { id: 'ou_other', name: 'Bob', isBot: false },
  ])
  assert.equal(threaded.chatType, 'group')
  assert.equal(threaded.threadId, 'omt_9')
  assert.equal(threaded.eventId, 'evt_2')
  assert.equal(threaded.mentionsBot, true)
  assert.equal(threaded.receivedAt, '2026-12-30T00:00:00.000Z')

  const dirty = {
    chatId: 'oc_group',
    chatType: 'group',
    messageId: 'om_3',
    senderId: OWNER,
    text: '只保留需要的信息',
    attachments: [{ kind: 'image', fileKey: 'img_1' }],
    rawEvent: { message: { content: 'secret transcript' } },
    appSecret: 'super-secret',
  } as unknown as FeishuIncomingLike
  const attachment = triggerFromFeishuIncoming(dirty, {
    botOpenId: BOT,
    mentionAlreadyFiltered: true,
  })
  assert.equal(attachment.hasAttachments, true)
  assert.equal(attachment.mentionsBot, true)
  assert.equal('rawEvent' in attachment, false)
  assert.equal('appSecret' in attachment, false)
  assert.equal(JSON.stringify(attachment).includes('super-secret'), false)
  assert.equal(JSON.stringify(attachment).includes('secret transcript'), false)

  const unmentioned = triggerFromFeishuIncoming(
    {
      chatId: 'oc_group',
      chatType: 'group',
      messageId: 'om_4',
      senderId: OWNER,
      text: '随便聊聊',
    },
    { botOpenId: BOT },
  )
  assert.equal(unmentioned.mentionsBot, false)
})

test('safe defaults keep personal owner-only and never enable team auto-accept', () => {
  const generic = createDefaultSourcePolicy()
  assert.deepEqual(generic, {
    enabled: false,
    allowedSenders: [],
    chatScope: 'allowlist',
    allowedChatIds: [],
    triggerMode: 'off',
    mentionOnly: true,
    teamAutoAccept: false,
  })
  assert.equal('ownerSenderId' in generic, false)

  const personal = createDefaultPersonalSourcePolicy(OWNER)
  assert.equal(personal.enabled, true)
  assert.equal(personal.ownerSenderId, OWNER)
  assert.deepEqual(personal.allowedSenders, [])
  assert.equal(personal.chatScope, 'personal')
  assert.deepEqual(personal.allowedChatIds, [])
  assert.equal(personal.mentionOnly, true)
  assert.equal(personal.teamAutoAccept, false)
  // Personal sources keep today's direct handling; only team sources can auto-accept work.
  assert.equal(personal.triggerMode, 'auto')

  const ownerDm = evaluatePolicy(personalTrigger(), personal, { sourceKind: 'feishu-personal' })
  assert.equal(ownerDm.decision, 'allow')
  assert.equal(ownerDm.reason, 'personal-owner')
  assert.equal(ownerDm.autoAccept, false)

  const team = createDefaultTeamSourcePolicy()
  assert.equal(team.enabled, false)
  assert.equal(team.triggerMode, 'off')
  assert.equal(team.teamAutoAccept, false)
  assert.equal(team.chatScope, 'allowlist')
  assert.deepEqual(team.allowedChatIds, [])
  assert.deepEqual(team.allowedSenders, [])
  assert.equal('ownerSenderId' in team, false)
})

test('owner private chat is admitted while non-owners and unconfigured owners are rejected', () => {
  const policy = createDefaultPersonalSourcePolicy(OWNER)
  const ownerDm = evaluatePolicy(personalTrigger(), policy, { sourceKind: 'feishu-personal' })
  assert.equal(ownerDm.decision, 'allow')
  assert.equal(ownerDm.reason, 'personal-owner')
  assert.equal(ownerDm.admitted, true)
  assert.equal(ownerDm.autoAccept, false)
  assert.equal(ownerDm.shouldRecord, true)
  assert.equal(ownerDm.sourceId, FEISHU_PERSONAL_SOURCE_ID)
  assert.equal(ownerDm.triggerId, 'om_1')

  const ownerGroup = evaluatePolicy(groupTrigger(), policy, { sourceKind: 'feishu-personal' })
  assert.equal(ownerGroup.decision, 'allow')
  assert.equal(ownerGroup.reason, 'personal-owner')

  const strangerDm = evaluatePolicy(personalTrigger({ senderId: STRANGER }), policy, {
    sourceKind: 'feishu-personal',
  })
  assert.equal(strangerDm.decision, 'ignore')
  assert.equal(strangerDm.reason, 'sender-not-allowed')
  assert.equal(strangerDm.admitted, false)
  assert.equal(strangerDm.autoAccept, false)
  assert.equal(strangerDm.shouldRecord, false)

  const strangerGroup = evaluatePolicy(groupTrigger({ senderId: STRANGER }), policy, {
    sourceKind: 'feishu-personal',
  })
  assert.equal(strangerGroup.decision, 'ignore')
  assert.equal(strangerGroup.reason, 'sender-not-allowed')

  const missingSender = evaluatePolicy(personalTrigger({ senderId: '  ' }), policy, {
    sourceKind: 'feishu-personal',
  })
  assert.equal(missingSender.decision, 'ignore')
  assert.equal(missingSender.reason, 'sender-missing')

  const noOwner = createDefaultPersonalSourcePolicy(undefined, { allowedSenders: [TEAMMATE] })
  for (const sender of [OWNER, TEAMMATE]) {
    const decision = evaluatePolicy(personalTrigger({ senderId: sender }), noOwner, {
      sourceKind: 'feishu-personal',
    })
    assert.equal(decision.decision, 'ignore')
    assert.equal(decision.reason, 'owner-not-configured')
    assert.equal(decision.admitted, false)
  }

  // Evaluating without a source kind is fail-closed: not personal allow, not team auto.
  const noContext = evaluatePolicy(personalTrigger(), policy)
  assert.equal(noContext.decision, 'observe')
  assert.equal(noContext.reason, 'team-auto-disabled')
  assert.equal(noContext.autoAccept, false)
})

test('allowedSenders admits listed teammates while keeping mention and sender gates', () => {
  const policy = createDefaultPersonalSourcePolicy(OWNER, { allowedSenders: [TEAMMATE] })
  const teammateDm = evaluatePolicy(personalTrigger({ senderId: TEAMMATE }), policy, {
    sourceKind: 'feishu-personal',
  })
  assert.equal(teammateDm.decision, 'allow')
  assert.equal(teammateDm.reason, 'personal-allowed-sender')
  assert.equal(teammateDm.autoAccept, false)

  const teammateGroup = evaluatePolicy(groupTrigger({ senderId: TEAMMATE }), policy, {
    sourceKind: 'feishu-personal',
  })
  assert.equal(teammateGroup.decision, 'allow')
  assert.equal(teammateGroup.reason, 'personal-allowed-sender')

  const unmentioned = evaluatePolicy(
    groupTrigger({ senderId: TEAMMATE, mentions: [], mentionsBot: false }),
    policy,
    { sourceKind: 'feishu-personal' },
  )
  assert.equal(unmentioned.decision, 'ignore')
  assert.equal(unmentioned.reason, 'mention-required')

  const stranger = evaluatePolicy(groupTrigger({ senderId: STRANGER }), policy, {
    sourceKind: 'feishu-personal',
  })
  assert.equal(stranger.decision, 'ignore')
  assert.equal(stranger.reason, 'sender-not-allowed')

  const owner = evaluatePolicy(groupTrigger(), policy, { sourceKind: 'feishu-personal' })
  assert.equal(owner.decision, 'allow')
  assert.equal(owner.reason, 'personal-owner')
})

test('chat scope only admits listed chats and allows personal chats only when no allowlist is set', () => {
  const team = teamPolicy()
  const allowedTeam = evaluatePolicy(
    groupTrigger({ sourceId: 'team-ops', chatId: 'oc_team', senderId: TEAMMATE }),
    team,
    { sourceKind: 'team-chat' },
  )
  assert.equal(allowedTeam.decision, 'auto')
  assert.equal(allowedTeam.reason, 'team-auto')

  const otherTeam = evaluatePolicy(
    groupTrigger({ sourceId: 'team-ops', chatId: 'oc_other', senderId: TEAMMATE }),
    team,
    { sourceKind: 'team-chat' },
  )
  assert.equal(otherTeam.decision, 'ignore')
  assert.equal(otherTeam.reason, 'chat-not-allowed')

  const ownerDmToTeam = evaluatePolicy(
    personalTrigger({ sourceId: 'team-ops', senderId: OWNER }),
    team,
    { sourceKind: 'team-chat' },
  )
  assert.equal(ownerDmToTeam.decision, 'ignore')
  assert.equal(ownerDmToTeam.reason, 'chat-not-allowed')

  const emptyAllowlist = teamPolicy({ allowedChatIds: [] })
  const noChats = evaluatePolicy(
    groupTrigger({ sourceId: 'team-ops', chatId: 'oc_team', senderId: TEAMMATE }),
    emptyAllowlist,
    { sourceKind: 'team-chat' },
  )
  assert.equal(noChats.decision, 'ignore')
  assert.equal(noChats.reason, 'chat-not-allowed')

  const personal = createDefaultPersonalSourcePolicy(OWNER, {
    allowedChatIds: ['oc_group_allowed'],
  })
  const allowedGroup = evaluatePolicy(groupTrigger({ chatId: 'oc_group_allowed' }), personal, {
    sourceKind: 'feishu-personal',
  })
  assert.equal(allowedGroup.decision, 'allow')
  assert.equal(allowedGroup.reason, 'personal-owner')

  const blockedGroup = evaluatePolicy(groupTrigger({ chatId: 'oc_group_other' }), personal, {
    sourceKind: 'feishu-personal',
  })
  assert.equal(blockedGroup.decision, 'ignore')
  assert.equal(blockedGroup.reason, 'chat-not-allowed')

  const ownerDmNotListed = evaluatePolicy(
    personalTrigger({ chatId: 'oc_dm_not_listed' }),
    personal,
    { sourceKind: 'feishu-personal' },
  )
  assert.equal(ownerDmNotListed.decision, 'ignore')
  assert.equal(ownerDmNotListed.reason, 'chat-not-allowed')

  const openPersonal = createDefaultPersonalSourcePolicy(OWNER)
  const ownerDm = evaluatePolicy(personalTrigger({ chatId: 'oc_dm_any' }), openPersonal, {
    sourceKind: 'feishu-personal',
  })
  assert.equal(ownerDm.decision, 'allow')
  assert.equal(ownerDm.reason, 'personal-owner')
  const ownerGroup = evaluatePolicy(groupTrigger({ chatId: 'oc_group_any' }), openPersonal, {
    sourceKind: 'feishu-personal',
  })
  assert.equal(ownerGroup.decision, 'allow')
  assert.equal(ownerGroup.reason, 'personal-owner')
})

test('mentionOnly requires an explicit bot mention in groups and can be explicitly relaxed', () => {
  const personal = createDefaultPersonalSourcePolicy(OWNER)
  const missing = evaluatePolicy(
    groupTrigger({ mentions: [], mentionsBot: false }),
    personal,
    { sourceKind: 'feishu-personal' },
  )
  assert.equal(missing.decision, 'ignore')
  assert.equal(missing.reason, 'mention-required')

  const otherOnly = evaluatePolicy(
    groupTrigger({
      mentions: [{ id: 'ou_other', name: 'Bob', isBot: false }],
      mentionsBot: false,
    }),
    personal,
    { sourceKind: 'feishu-personal' },
  )
  assert.equal(otherOnly.decision, 'ignore')
  assert.equal(otherOnly.reason, 'mention-required')

  const privateNoMention = evaluatePolicy(
    personalTrigger({ mentions: [], mentionsBot: false }),
    personal,
    { sourceKind: 'feishu-personal' },
  )
  assert.equal(privateNoMention.decision, 'allow')

  const relaxedPersonal = createDefaultPersonalSourcePolicy(OWNER, { mentionOnly: false })
  const relaxed = evaluatePolicy(
    groupTrigger({ mentions: [], mentionsBot: false }),
    relaxedPersonal,
    { sourceKind: 'feishu-personal' },
  )
  assert.equal(relaxed.decision, 'allow')

  const relaxedTeam = teamPolicy({ mentionOnly: false })
  const teamNoMention = evaluatePolicy(
    groupTrigger({
      sourceId: 'team-ops',
      chatId: 'oc_team',
      senderId: TEAMMATE,
      mentions: [],
      mentionsBot: false,
    }),
    relaxedTeam,
    { sourceKind: 'team-chat' },
  )
  assert.equal(teamNoMention.decision, 'auto')

  const legacyGroup = triggerFromFeishuIncoming(
    {
      chatId: 'oc_group',
      chatType: 'group',
      messageId: 'om_legacy',
      senderId: OWNER,
      text: '检查项目',
    },
    { botOpenId: BOT, mentionAlreadyFiltered: true },
  )
  const legacyDecision = evaluatePolicy(legacyGroup, personal, {
    sourceKind: 'feishu-personal',
  })
  assert.equal(legacyDecision.decision, 'allow')
  assert.equal(legacyDecision.reason, 'personal-owner')
})

test('observe mode records triggers without admitting or executing them', () => {
  const observePersonal = createDefaultPersonalSourcePolicy(OWNER, { triggerMode: 'observe' })
  const observed = evaluatePolicy(personalTrigger(), observePersonal, {
    sourceKind: 'feishu-personal',
  })
  assert.equal(observed.decision, 'observe')
  assert.equal(observed.reason, 'observe-mode')
  assert.equal(observed.admitted, false)
  assert.equal(observed.autoAccept, false)
  assert.equal(observed.shouldRecord, true)

  const observeTeam = teamPolicy({ triggerMode: 'observe' })
  const observedTeam = evaluatePolicy(
    groupTrigger({ sourceId: 'team-ops', chatId: 'oc_team', senderId: TEAMMATE }),
    observeTeam,
    { sourceKind: 'team-chat' },
  )
  assert.equal(observedTeam.decision, 'observe')
  assert.equal(observedTeam.reason, 'observe-mode')
  assert.equal(observedTeam.admitted, false)
  assert.equal(observedTeam.autoAccept, false)

  const offPersonal = createDefaultPersonalSourcePolicy(OWNER, { triggerMode: 'off' })
  const off = evaluatePolicy(personalTrigger(), offPersonal, { sourceKind: 'feishu-personal' })
  assert.equal(off.decision, 'ignore')
  assert.equal(off.reason, 'mode-off')
  assert.equal(off.shouldRecord, false)

  const disabled = createDefaultPersonalSourcePolicy(OWNER, {
    enabled: false,
    triggerMode: 'observe',
  })
  const disabledDecision = evaluatePolicy(personalTrigger(), disabled, {
    sourceKind: 'feishu-personal',
  })
  assert.equal(disabledDecision.decision, 'ignore')
  assert.equal(disabledDecision.reason, 'source-disabled')

  const observeStranger = evaluatePolicy(personalTrigger({ senderId: STRANGER }), observePersonal, {
    sourceKind: 'feishu-personal',
  })
  assert.equal(observeStranger.decision, 'ignore')
  assert.equal(observeStranger.reason, 'sender-not-allowed')
})

test('team auto intake requires an active source, configured owner and explicit teamAutoAccept', () => {
  const disabledTeam = createDefaultTeamSourcePolicy({
    ownerSenderId: OWNER,
    allowedSenders: [TEAMMATE],
    allowedChatIds: ['oc_team'],
    triggerMode: 'auto',
    teamAutoAccept: true,
  })
  const disabledDecision = evaluatePolicy(
    groupTrigger({ sourceId: 'team-ops', chatId: 'oc_team', senderId: TEAMMATE }),
    disabledTeam,
    { sourceKind: 'team-chat' },
  )
  assert.equal(disabledDecision.decision, 'ignore')
  assert.equal(disabledDecision.reason, 'source-disabled')

  const offTeam = teamPolicy({ triggerMode: 'off' })
  const offDecision = evaluatePolicy(
    groupTrigger({ sourceId: 'team-ops', chatId: 'oc_team', senderId: TEAMMATE }),
    offTeam,
    { sourceKind: 'team-chat' },
  )
  assert.equal(offDecision.decision, 'ignore')
  assert.equal(offDecision.reason, 'mode-off')

  const notExplicit = teamPolicy({ teamAutoAccept: false })
  const observed = evaluatePolicy(
    groupTrigger({ sourceId: 'team-ops', chatId: 'oc_team', senderId: TEAMMATE }),
    notExplicit,
    { sourceKind: 'team-chat' },
  )
  assert.equal(observed.decision, 'observe')
  assert.equal(observed.reason, 'team-auto-disabled')
  assert.equal(observed.admitted, false)
  assert.equal(observed.autoAccept, false)
  assert.equal(observed.shouldRecord, true)

  const explicit = teamPolicy()
  const auto = evaluatePolicy(
    groupTrigger({ sourceId: 'team-ops', chatId: 'oc_team', senderId: TEAMMATE }),
    explicit,
    { sourceKind: 'team-chat' },
  )
  assert.equal(auto.decision, 'auto')
  assert.equal(auto.reason, 'team-auto')
  assert.equal(auto.admitted, true)
  assert.equal(auto.autoAccept, true)

  const noOwner = createDefaultTeamSourcePolicy({
    enabled: true,
    allowedSenders: [TEAMMATE],
    allowedChatIds: ['oc_team'],
    triggerMode: 'auto',
    teamAutoAccept: true,
  })
  for (const sender of [OWNER, TEAMMATE]) {
    const decision = evaluatePolicy(
      groupTrigger({ sourceId: 'team-ops', chatId: 'oc_team', senderId: sender }),
      noOwner,
      { sourceKind: 'team-chat' },
    )
    assert.equal(decision.decision, 'ignore')
    assert.equal(decision.reason, 'owner-not-configured')
  }

  // teamAutoAccept has no effect on personal sources: they stay regular allow decisions.
  const personalWithFlag = createDefaultPersonalSourcePolicy(OWNER, { teamAutoAccept: true })
  const personalDecision = evaluatePolicy(personalTrigger(), personalWithFlag, {
    sourceKind: 'feishu-personal',
  })
  assert.equal(personalDecision.decision, 'allow')
  assert.equal(personalDecision.autoAccept, false)
})

test('empty triggers ask for clarification unless they carry attachments', () => {
  const personal = createDefaultPersonalSourcePolicy(OWNER)
  const empty = evaluatePolicy(personalTrigger({ text: '   ' }), personal, {
    sourceKind: 'feishu-personal',
  })
  assert.equal(empty.decision, 'clarify')
  assert.equal(empty.reason, 'empty-content')
  assert.equal(empty.admitted, false)
  assert.equal(empty.autoAccept, false)
  assert.equal(empty.shouldRecord, true)

  const attachment = evaluatePolicy(
    personalTrigger({ text: '', hasAttachments: true }),
    personal,
    { sourceKind: 'feishu-personal' },
  )
  assert.equal(attachment.decision, 'allow')
  assert.equal(attachment.reason, 'personal-owner')

  const observeEmpty = evaluatePolicy(
    personalTrigger({ text: '' }),
    createDefaultPersonalSourcePolicy(OWNER, { triggerMode: 'observe' }),
    { sourceKind: 'feishu-personal' },
  )
  assert.equal(observeEmpty.decision, 'observe')

  const teamEmpty = evaluatePolicy(
    groupTrigger({ sourceId: 'team-ops', chatId: 'oc_team', senderId: TEAMMATE, text: '' }),
    teamPolicy(),
    { sourceKind: 'team-chat' },
  )
  assert.equal(teamEmpty.decision, 'clarify')
  assert.equal(teamEmpty.reason, 'empty-content')
})

test('SourceRegistry registers, resolves and lists sources and admits through their policy', () => {
  const registry = new SourceRegistry()
  const personal = createFeishuPersonalSource({ ownerSenderId: OWNER })
  const team = createTeamChatSource({ id: 'team-ops', name: 'Team Ops' })
  registry.register(team)
  registry.register(personal)
  assert.equal(registry.has('feishu-personal'), true)
  assert.equal(registry.get('team-ops'), team)
  assert.equal(registry.get('missing'), undefined)
  assert.deepEqual(
    registry.list().map((source) => source.id),
    ['feishu-personal', 'team-ops'],
  )
  assert.throws(() => registry.register(personal), /already registered/)

  const allowed = registry.admit(personalTrigger())
  assert.equal(allowed.decision, 'allow')
  assert.equal(allowed.reason, 'personal-owner')

  const defaultTeam = registry.admit(
    groupTrigger({ sourceId: 'team-ops', chatId: 'oc_team', senderId: TEAMMATE }),
  )
  assert.equal(defaultTeam.decision, 'ignore')
  assert.equal(defaultTeam.reason, 'source-disabled')

  const unknown = registry.admit(personalTrigger({ sourceId: 'unknown-source' }))
  assert.equal(unknown.decision, 'ignore')
  assert.equal(unknown.reason, 'source-not-registered')

  const enabledTeam = createTeamChatSource({
    id: 'team-auto',
    policy: {
      enabled: true,
      ownerSenderId: OWNER,
      allowedSenders: [TEAMMATE],
      allowedChatIds: ['oc_team'],
      triggerMode: 'auto',
    },
  })
  registry.register(enabledTeam)
  const observed = registry.admit(
    groupTrigger({ sourceId: 'team-auto', chatId: 'oc_team', senderId: TEAMMATE }),
  )
  assert.equal(observed.decision, 'observe')
  assert.equal(observed.reason, 'team-auto-disabled')

  const disabled = createFeishuPersonalSource({
    ownerSenderId: OWNER,
    policy: { enabled: false },
  })
  const disabledRegistry = new SourceRegistry([disabled])
  const disabledDecision = disabledRegistry.admit(personalTrigger())
  assert.equal(disabledDecision.decision, 'ignore')
  assert.equal(disabledDecision.reason, 'source-disabled')
})

test('persistence helpers strip raw payloads and thread helpers preserve subscription state', () => {
  const trigger = {
    ...personalTrigger(),
    raw: { appSecret: 'super-secret', event: { text: 'private transcript' } },
  }
  const safe = triggerForPersistence(trigger)
  assert.equal('raw' in safe, false)
  assert.equal(JSON.stringify(safe).includes('super-secret'), false)
  assert.equal(JSON.stringify(safe).includes('private transcript'), false)
  assert.deepEqual(safe, personalTrigger())
  assert.equal('raw' in trigger, true)

  const now = '2026-12-30T00:00:00.000Z'
  const thread = createThreadFromTrigger(groupTrigger({ threadId: 'omt_1' }), now)
  assert.deepEqual(thread, {
    sourceId: FEISHU_PERSONAL_SOURCE_ID,
    chatId: 'oc_group',
    chatType: 'group',
    threadId: 'omt_1',
    subscriptionState: 'none',
    createdAt: now,
    updatedAt: now,
  })
  assert.equal('ticketId' in thread, false)
  assert.equal(threadKeyFor(thread), 'feishu-personal:oc_group:thread:omt_1')
  assert.equal(
    threadKeyFor({ sourceId: FEISHU_PERSONAL_SOURCE_ID, chatId: 'oc_dm' }),
    'feishu-personal:oc_dm',
  )

  const subscribed = { ...thread, ticketId: 'T1', subscriptionState: 'ticket' as const }
  assert.equal(subscribed.ticketId, 'T1')
  assert.equal(subscribed.subscriptionState, 'ticket')
  assert.equal(threadKeyFor(subscribed), threadKeyFor(thread))
})

test('Feishu personal source factory preserves personal defaults while team sources stay reserved', () => {
  const anonymous = createFeishuPersonalSource()
  assert.equal(anonymous.id, FEISHU_PERSONAL_SOURCE_ID)
  assert.equal(anonymous.kind, 'feishu-personal')
  assert.equal(anonymous.status, 'active')
  assert.equal(anonymous.policy.enabled, true)
  assert.equal(anonymous.policy.teamAutoAccept, false)
  assert.deepEqual(anonymous.policy.allowedSenders, [])
  const denied = new SourceRegistry([anonymous]).admit(personalTrigger())
  assert.equal(denied.decision, 'ignore')
  assert.equal(denied.reason, 'owner-not-configured')

  const personal = createFeishuPersonalSource({ ownerSenderId: OWNER, name: 'MyLuLu Feishu' })
  assert.equal(personal.name, 'MyLuLu Feishu')
  assert.equal(personal.policy.ownerSenderId, OWNER)
  assert.equal(personal.policy.chatScope, 'personal')
  assert.equal(personal.policy.mentionOnly, true)
  assert.equal(personal.policy.teamAutoAccept, false)

  const team = createTeamChatSource({ id: 'team-reserved', name: 'Reserved Team Chat' })
  assert.equal(team.kind, 'team-chat')
  assert.equal(team.status, 'disabled')
  assert.equal(team.policy.enabled, false)
  assert.equal(team.policy.triggerMode, 'off')
  assert.equal(team.policy.teamAutoAccept, false)
  assert.deepEqual(team.policy.allowedChatIds, [])
})
