import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

export type CandidateKind = 'task' | 'project' | 'schedule' | 'memory' | 'skill'

export interface CandidateRef {
  kind: CandidateKind
  id: string
  label: string
  detail?: string
  status?: string
}

export interface PendingAction {
  kind: string
  action?: string
  candidateIds?: string[]
  missing?: string[]
  createdAt?: string
}

export interface ConversationAttachment {
  kind: 'image' | 'file'
  path: string
  fileName: string
  size: number
  at?: string
}

export interface ConversationReferences {
  lastTaskId?: string
  lastProject?: string
  lastSkill?: string
  lastMemoryContent?: string
  referencesCleared?: boolean
  pending?: {
    kind: string
    value?: string
  }
  candidates?: CandidateRef[]
  pendingAction?: PendingAction
  recentAttachments?: ConversationAttachment[]
  updatedAt?: string
}

export const PENDING_SELECTION_TTL_MS = 10 * 60 * 1000

export class ConversationContextFileError extends Error {
  readonly filePath: string

  constructor(filePath: string) {
    super(
      `会话引用文件损坏：${filePath}。原文件未修改；请先备份并移走该文件后重启。`,
    )
    this.name = 'ConversationContextFileError'
    this.filePath = filePath
  }
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || (typeof value === 'string' && value.trim().length > 0)
}

function isOptionalStringArray(value: unknown): value is string[] | undefined {
  return (
    value === undefined ||
    (Array.isArray(value) &&
      value.every((item) => typeof item === 'string' && item.trim().length > 0))
  )
}

function parseCandidates(value: unknown): CandidateRef[] | undefined {
  if (!Array.isArray(value)) return undefined
  const candidates: CandidateRef[] = []
  for (const item of value) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return undefined
    const candidate = item as Record<string, unknown>
    if (
      typeof candidate.kind !== 'string' ||
      !['task', 'project', 'schedule', 'memory', 'skill'].includes(candidate.kind) ||
      typeof candidate.id !== 'string' ||
      !candidate.id.trim() ||
      typeof candidate.label !== 'string' ||
      !candidate.label.trim() ||
      !isOptionalString(candidate.detail) ||
      !isOptionalString(candidate.status)
    ) {
      return undefined
    }
    candidates.push({
      kind: candidate.kind as CandidateKind,
      id: candidate.id,
      label: candidate.label,
      ...(typeof candidate.detail === 'string' ? { detail: candidate.detail } : {}),
      ...(typeof candidate.status === 'string' ? { status: candidate.status } : {}),
    })
  }
  return candidates
}

function parsePendingAction(value: unknown): PendingAction | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const pending = value as Record<string, unknown>
  if (
    typeof pending.kind !== 'string' ||
    !pending.kind.trim() ||
    !isOptionalString(pending.action) ||
    !isOptionalStringArray(pending.candidateIds) ||
    !isOptionalStringArray(pending.missing) ||
    !isOptionalString(pending.createdAt)
  ) {
    return undefined
  }
  return {
    kind: pending.kind,
    ...(typeof pending.action === 'string' ? { action: pending.action } : {}),
    ...(pending.candidateIds ? { candidateIds: pending.candidateIds } : {}),
    ...(pending.missing ? { missing: pending.missing } : {}),
    ...(typeof pending.createdAt === 'string' ? { createdAt: pending.createdAt } : {}),
  }
}

function parseAttachments(value: unknown): ConversationAttachment[] | undefined {
  if (!Array.isArray(value)) return undefined
  const attachments: ConversationAttachment[] = []
  for (const item of value) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return undefined
    const attachment = item as Record<string, unknown>
    if (
      (attachment.kind !== 'image' && attachment.kind !== 'file') ||
      typeof attachment.path !== 'string' ||
      !attachment.path.trim() ||
      typeof attachment.fileName !== 'string' ||
      !attachment.fileName.trim() ||
      typeof attachment.size !== 'number' ||
      !Number.isFinite(attachment.size) ||
      attachment.size < 0 ||
      !isOptionalString(attachment.at)
    ) {
      return undefined
    }
    attachments.push({
      kind: attachment.kind,
      path: attachment.path,
      fileName: attachment.fileName,
      size: attachment.size,
      ...(typeof attachment.at === 'string' ? { at: attachment.at } : {}),
    })
  }
  return attachments
}

function parseReferences(value: unknown): ConversationReferences | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const item = value as Record<string, unknown>
  if (
    !isOptionalString(item.lastTaskId) ||
    !isOptionalString(item.lastProject) ||
    !isOptionalString(item.lastSkill) ||
    !isOptionalString(item.lastMemoryContent) ||
    !isOptionalString(item.updatedAt) ||
    (item.referencesCleared !== undefined && typeof item.referencesCleared !== 'boolean')
  ) {
    return undefined
  }
  const references: ConversationReferences = {}
  if (typeof item.lastTaskId === 'string') references.lastTaskId = item.lastTaskId
  if (typeof item.lastProject === 'string') references.lastProject = item.lastProject
  if (typeof item.lastSkill === 'string') references.lastSkill = item.lastSkill
  if (typeof item.lastMemoryContent === 'string') {
    references.lastMemoryContent = item.lastMemoryContent
  }
  if (typeof item.updatedAt === 'string') references.updatedAt = item.updatedAt
  if (typeof item.referencesCleared === 'boolean') {
    references.referencesCleared = item.referencesCleared
  }
  if (item.candidates !== undefined) {
    const candidates = parseCandidates(item.candidates)
    if (!candidates) return undefined
    references.candidates = candidates
  }
  if (item.pendingAction !== undefined) {
    const pendingAction = parsePendingAction(item.pendingAction)
    if (!pendingAction) return undefined
    references.pendingAction = pendingAction
  }
  if (item.recentAttachments !== undefined) {
    const attachments = parseAttachments(item.recentAttachments)
    if (!attachments) return undefined
    references.recentAttachments = attachments
  }
  if (item.pending !== undefined) {
    if (typeof item.pending !== 'object' || item.pending === null || Array.isArray(item.pending)) {
      return undefined
    }
    const pending = item.pending as Record<string, unknown>
    if (typeof pending.kind !== 'string' || !pending.kind.trim()) return undefined
    if (!isOptionalString(pending.value)) return undefined
    references.pending = {
      kind: pending.kind,
      ...(typeof pending.value === 'string' ? { value: pending.value } : {}),
    }
  }
  return references
}

/**
 * Small per-conversation reference store used by natural-language tools.
 * It never stores task results, messages or private memory; only explicit
 * references needed to resolve "this project" or "the last task".
 */
export class ConversationContextStore {
  private state: Map<string, ConversationReferences> | undefined
  private queue: Promise<void> = Promise.resolve()

  constructor(private readonly filePath: string) {}

  async get(key: string): Promise<ConversationReferences> {
    return this.enqueue(async () => ({ ...(await this.load()).get(key) }))
  }

  async update(key: string, patch: ConversationReferences): Promise<ConversationReferences> {
    return this.enqueue(async () => {
      const current = await this.load()
      const previous = current.get(key) ?? {}
      const next: ConversationReferences = {
        ...previous,
        ...patch,
        updatedAt: new Date().toISOString(),
      }
      if (
        patch.referencesCleared === undefined &&
        (patch.lastTaskId !== undefined ||
          patch.lastProject !== undefined ||
          patch.lastSkill !== undefined)
      ) {
        next.referencesCleared = false
      }
      const map = new Map(current)
      map.set(key, next)
      await this.persist(map)
      this.state = map
      return { ...next }
    })
  }

  async clearAttachments(key: string): Promise<void> {
    await this.enqueue(async () => {
      const current = await this.load()
      const previous = current.get(key)
      if (!previous || previous.recentAttachments === undefined) return
      const next = new Map(current)
      const updated = { ...previous }
      delete updated.recentAttachments
      updated.updatedAt = new Date().toISOString()
      next.set(key, updated)
      await this.persist(next)
      this.state = next
    })
  }

  /** Drop an unresolved candidate choice and its pending action together. */
  async clearTransientSelection(key: string): Promise<void> {
    await this.enqueue(async () => {
      const current = await this.load()
      const previous = current.get(key)
      if (
        !previous ||
        (previous.candidates === undefined && previous.pendingAction === undefined)
      ) {
        return
      }
      const next = new Map(current)
      const updated = { ...previous }
      delete updated.candidates
      delete updated.pendingAction
      updated.updatedAt = new Date().toISOString()
      next.set(key, updated)
      await this.persist(next)
      this.state = next
    })
  }

  /**
   * Drop a pending candidate choice if it is older than the selection TTL.
   * Return the current references after pruning so callers can snapshot once
   * and use the same state for resolution and semantic review.
   */
  async pruneExpiredTransient(
    key: string,
    nowMs: number = Date.now(),
  ): Promise<ConversationReferences> {
    return this.enqueue(async () => {
      const current = await this.load()
      const previous = current.get(key)
      if (!previous) return {}
      const createdAt = previous.pendingAction?.createdAt
      const createdMs = createdAt ? Date.parse(createdAt) : Number.NaN
      if (
        previous.pendingAction !== undefined &&
        Number.isFinite(createdMs) &&
        nowMs - createdMs > PENDING_SELECTION_TTL_MS
      ) {
        const next = new Map(current)
        const updated = { ...previous }
        delete updated.pendingAction
        delete updated.candidates
        updated.updatedAt = new Date(nowMs).toISOString()
        next.set(key, updated)
        await this.persist(next)
        this.state = next
        return { ...updated }
      }
      return { ...previous }
    })
  }

  async clearProjectReference(key: string, projectName?: string): Promise<void> {
    await this.enqueue(async () => {
      const current = await this.load()
      const previous = current.get(key)
      if (!previous || previous.lastProject === undefined) return
      if (projectName !== undefined && previous.lastProject !== projectName) return
      const next = new Map(current)
      const updated = { ...previous }
      delete updated.lastProject
      updated.updatedAt = new Date().toISOString()
      next.set(key, updated)
      await this.persist(next)
      this.state = next
    })
  }

  async clearMemoryReference(key: string, content?: string): Promise<void> {
    await this.enqueue(async () => {
      const current = await this.load()
      const previous = current.get(key)
      if (!previous || previous.lastMemoryContent === undefined) return
      if (content !== undefined) {
        const normalizedCurrent = previous.lastMemoryContent.replace(/\s+/g, ' ').trim()
        const normalizedTarget = content.replace(/\s+/g, ' ').trim()
        if (normalizedCurrent !== normalizedTarget) return
      }
      const next = new Map(current)
      const updated = { ...previous }
      delete updated.lastMemoryContent
      updated.updatedAt = new Date().toISOString()
      next.set(key, updated)
      await this.persist(next)
      this.state = next
    })
  }

  async clearPendingAction(key: string): Promise<void> {
    await this.enqueue(async () => {
      const current = await this.load()
      const previous = current.get(key)
      if (!previous || previous.pendingAction === undefined) return
      const next = new Map(current)
      const updated = { ...previous }
      delete updated.pendingAction
      updated.updatedAt = new Date().toISOString()
      next.set(key, updated)
      await this.persist(next)
      this.state = next
    })
  }

  async clear(key: string): Promise<void> {
    await this.enqueue(async () => {
      const current = await this.load()
      const next = new Map(current)
      next.set(key, {
        referencesCleared: true,
        updatedAt: new Date().toISOString(),
      })
      await this.persist(next)
      this.state = next
    })
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation, operation)
    this.queue = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  private async load(): Promise<Map<string, ConversationReferences>> {
    if (this.state) return this.state
    let text: string
    try {
      text = await readFile(this.filePath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.state = new Map()
        return this.state
      }
      throw error
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new ConversationContextFileError(this.filePath)
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new ConversationContextFileError(this.filePath)
    }
    const state = new Map<string, ConversationReferences>()
    for (const [key, value] of Object.entries(parsed)) {
      if (!key.trim()) throw new ConversationContextFileError(this.filePath)
      const references = parseReferences(value)
      if (!references) throw new ConversationContextFileError(this.filePath)
      state.set(key, references)
    }
    this.state = state
    return this.state
  }

  private async persist(state: Map<string, ConversationReferences>): Promise<void> {
    const directory = path.dirname(this.filePath)
    const temporary = path.join(
      directory,
      `.${path.basename(this.filePath)}.${process.pid}.${randomUUID()}.tmp`,
    )
    await mkdir(directory, { recursive: true, mode: 0o700 })
    try {
      await writeFile(
        temporary,
        `${JSON.stringify(Object.fromEntries(state), null, 2)}\n`,
        { encoding: 'utf8', mode: 0o600, flag: 'wx' },
      )
      await rename(temporary, this.filePath)
    } catch (error) {
      await rm(temporary, { force: true })
      throw error
    }
  }
}
