import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { sanitizedWorkerEnv } from '../workers/process.js'
import type { WorkerBackendName } from '../workers/types.js'
import type { ProjectResolution } from '../tools/runtime.js'

const execFileAsync = promisify(execFile)
const BACKENDS = new Set<string>(['codex', 'dsh'])
const MAX_NAME_CHARS = 64
const MAX_DESCRIPTION_CHARS = 500

export class ProjectFileError extends Error {
  readonly filePath: string

  constructor(filePath: string) {
    super(
      `项目文件损坏：${filePath}。原文件未修改；请先备份并移走该文件后重启。`,
    )
    this.name = 'ProjectFileError'
    this.filePath = filePath
  }
}

export type ProjectErrorCode = 'invalid' | 'conflict' | 'not-found' | 'path'

export class ProjectError extends Error {
  readonly code: ProjectErrorCode

  constructor(code: ProjectErrorCode, message: string) {
    super(message)
    this.name = 'ProjectError'
    this.code = code
  }
}

export interface ProjectRecord {
  name: string
  aliases: string[]
  path: string
  defaultBackend: WorkerBackendName
  description?: string
}

function normalizeName(value: string): string {
  return value.trim().toLowerCase()
}

function validateLabel(value: string, field: string): string {
  const trimmed = value.trim()
  if (!trimmed) throw new ProjectError('invalid', `${field}不能为空。`)
  if (Array.from(trimmed).length > MAX_NAME_CHARS) {
    throw new ProjectError('invalid', `${field}过长（最多 ${MAX_NAME_CHARS} 个字符）。`)
  }
  if (/\s/.test(trimmed)) {
    throw new ProjectError('invalid', `${field}不能包含空白；包含空白的名称请用引号以外的形式简化。`)
  }
  if (trimmed.startsWith('-')) throw new ProjectError('invalid', `${field}不能以 - 开头。`)
  return trimmed
}

function expandHome(value: string): string {
  const home = process.env.HOME || os.homedir()
  if (value === '~') return home
  if (value.startsWith('~/')) return path.join(home, value.slice(2))
  return value
}

function looksLikePath(value: string): boolean {
  return (
    value.startsWith('/') ||
    value.startsWith('~/') ||
    value === '~' ||
    value.startsWith('./') ||
    value.startsWith('../')
  )
}

async function inspectGitProject(inputPath: string): Promise<
  | { ok: true; root: string; head: string }
  | { ok: false; message: string }
> {
  const expanded = path.resolve(expandHome(inputPath.trim()))
  const env = { ...sanitizedWorkerEnv(process.env), GIT_TERMINAL_PROMPT: '0' }
  let root: string
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-C', expanded, 'rev-parse', '--show-toplevel'],
      { timeout: 10_000, maxBuffer: 64 * 1024, env },
    )
    root = path.resolve(stdout.trim())
    if (!stdout.trim()) throw new Error('missing root')
  } catch {
    return {
      ok: false,
      message:
        '无法访问该项目路径，或该项目不是 Git 仓库。请提供本机绝对路径或 ~/ 路径。',
    }
  }
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-C', root, 'rev-parse', '--verify', 'HEAD'],
      { timeout: 10_000, maxBuffer: 64 * 1024, env },
    )
    const head = stdout.trim()
    if (!/^[0-9a-f]{7,64}$/i.test(head)) throw new Error('invalid head')
    return { ok: true, root, head }
  } catch {
    return {
      ok: false,
      message: '项目没有可用的 HEAD 提交，无法登记为项目。请先在项目中创建至少一次提交。',
    }
  }
}

function parseProject(value: unknown): ProjectRecord | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const item = value as Record<string, unknown>
  if (
    typeof item.name !== 'string' ||
    !item.name.trim() ||
    typeof item.path !== 'string' ||
    !item.path.trim() ||
    !Array.isArray(item.aliases) ||
    typeof item.defaultBackend !== 'string' ||
    !BACKENDS.has(item.defaultBackend) ||
    (item.description !== undefined &&
      (typeof item.description !== 'string' || !item.description.trim()))
  ) {
    return undefined
  }
  if (item.aliases.some((alias) => typeof alias !== 'string' || !alias.trim())) return undefined
  const aliases = item.aliases.map((alias) => String(alias).trim())
  const normalized = [normalizeName(item.name), ...aliases.map(normalizeName)]
  if (new Set(normalized).size !== normalized.length) return undefined
  return {
    name: item.name.trim(),
    aliases,
    path: path.resolve(item.path),
    defaultBackend: item.defaultBackend as WorkerBackendName,
    ...(typeof item.description === 'string' && item.description.trim()
      ? { description: item.description.trim() }
      : {}),
  }
}

export interface ProjectAddInput {
  name: string
  path: string
  aliases?: string[]
  defaultBackend?: WorkerBackendName
  description?: string
}

/**
 * Local project registry stored as $BOT_HOME/projects.json. It only maps
 * names/aliases to real Git roots; it never stores repository contents,
 * credentials or chat data.
 */
export class ProjectStore {
  private state: Map<string, ProjectRecord> | undefined
  private queue: Promise<void> = Promise.resolve()

  constructor(private readonly filePath: string) {}

  async list(): Promise<ProjectRecord[]> {
    return this.enqueue(async () => {
      const records = [...(await this.load()).values()].map((record) => ({
        ...record,
        aliases: [...record.aliases],
      }))
      return records.sort((left, right) => left.name.localeCompare(right.name))
    })
  }

  async get(name: string): Promise<ProjectRecord | undefined> {
    return this.enqueue(async () => {
      const record = this.find(await this.load(), name)
      return record
        ? { ...record, aliases: [...record.aliases] }
        : undefined
    })
  }

  async add(input: ProjectAddInput): Promise<ProjectRecord> {
    return this.enqueue(async () => {
      const name = validateLabel(input.name, '项目名称')
      const backend = input.defaultBackend ?? 'codex'
      if (!BACKENDS.has(backend)) {
        throw new ProjectError('invalid', '不支持的默认后端，只能使用 codex 或 dsh。')
      }
      const description = input.description?.trim()
      if (description && Array.from(description).length > MAX_DESCRIPTION_CHARS) {
        throw new ProjectError('invalid', `项目描述过长（最多 ${MAX_DESCRIPTION_CHARS} 个字符）。`)
      }
      const current = await this.load()
      const conflict = this.find(current, name)
      if (conflict) {
        throw new ProjectError(
          'conflict',
          `名称“${name}”已映射到项目“${conflict.name}”，请先删除或换一个名称。`,
        )
      }
      const aliases: string[] = []
      const normalizedLabels = new Set<string>([normalizeName(name)])
      for (const rawAlias of input.aliases ?? []) {
        const alias = validateLabel(rawAlias, '别名')
        const normalized = normalizeName(alias)
        if (normalized === normalizeName(name)) {
          throw new ProjectError('conflict', `别名“${alias}”不能与项目名称相同。`)
        }
        if (normalizedLabels.has(normalized)) continue
        const aliasConflict = this.find(current, alias)
        if (aliasConflict) {
          throw new ProjectError(
            'conflict',
            `“${alias}”已映射到项目“${aliasConflict.name}”，不会静默替换。`,
          )
        }
        normalizedLabels.add(normalized)
        aliases.push(alias)
      }
      const repository = await inspectGitProject(input.path)
      if (!repository.ok) throw new ProjectError('path', repository.message)
      const record: ProjectRecord = {
        name,
        aliases,
        path: repository.root,
        defaultBackend: backend as WorkerBackendName,
        ...(description ? { description } : {}),
      }
      await this.saveMap(current, record)
      return { ...record, aliases: [...aliases] }
    })
  }

  async addAlias(name: string, aliasInput: string): Promise<ProjectRecord> {
    return this.enqueue(async () => {
      const current = await this.load()
      const record = this.find(current, name)
      if (!record) throw new ProjectError('not-found', `没有找到项目“${name.trim()}”。`)
      const alias = validateLabel(aliasInput, '别名')
      const existing = this.find(current, alias)
      if (existing) {
        throw new ProjectError(
          'conflict',
          `“${alias}”已映射到项目“${existing.name}”，不会静默替换。`,
        )
      }
      const nextRecord: ProjectRecord = {
        ...record,
        aliases: [...record.aliases, alias],
      }
      await this.saveMap(current, nextRecord)
      return { ...nextRecord, aliases: [...nextRecord.aliases] }
    })
  }

  async setBackend(name: string, backend: WorkerBackendName): Promise<ProjectRecord> {
    return this.enqueue(async () => {
      if (!BACKENDS.has(backend)) {
        throw new ProjectError('invalid', '不支持的默认后端，只能使用 codex 或 dsh。')
      }
      const current = await this.load()
      const record = this.find(current, name)
      if (!record) throw new ProjectError('not-found', `没有找到项目“${name.trim()}”。`)
      const nextRecord: ProjectRecord = { ...record, defaultBackend: backend }
      await this.saveMap(current, nextRecord)
      return { ...nextRecord, aliases: [...nextRecord.aliases] }
    })
  }

  async remove(name: string): Promise<ProjectRecord | undefined> {
    return this.enqueue(async () => {
      const current = await this.load()
      const record = this.find(current, name)
      if (!record) return undefined
      const next = new Map(current)
      next.delete(record.name)
      await this.persist(next)
      this.state = next
      return { ...record, aliases: [...record.aliases] }
    })
  }

  /**
   * Resolve an explicit project name/alias or legacy local path. Unknown names
   * never fall back to filesystem guesses.
   */
  async resolve(input: string | undefined, previous?: string): Promise<ProjectResolution> {
    const raw = (input ?? previous)?.trim()
    if (!raw) {
      return {
        ok: false,
        clarify: true,
        error: '需要先明确项目。请提供已注册的项目名、别名或本机 Git 项目绝对路径。',
      }
    }
    const records = await this.list()
    const normalized = normalizeName(raw)
    const matches = records.filter(
      (record) =>
        normalizeName(record.name) === normalized ||
        record.aliases.some((alias) => normalizeName(alias) === normalized),
    )
    if (matches.length > 1) {
      return {
        ok: false,
        clarify: true,
        error: `项目“${raw}”存在多个匹配（${matches
          .map((record) => record.name)
          .join('、')}），请确认要使用哪一个。`,
      }
    }
    const record = matches[0]
    if (record) {
      const repository = await inspectGitProject(record.path)
      if (!repository.ok) {
        return {
          ok: false,
          error: `项目“${record.name}”的登记路径已失效或不再是 Git 仓库，请检查后使用 /project remove 并重新登记。`,
        }
      }
      return {
        ok: true,
        projectPath: repository.root,
        backend: record.defaultBackend,
        displayName: record.name,
      }
    }
    if (looksLikePath(raw)) {
      const repository = await inspectGitProject(raw)
      if (!repository.ok) return { ok: false, error: repository.message }
      return {
        ok: true,
        projectPath: repository.root,
        displayName: repository.root,
      }
    }
    return {
      ok: false,
      clarify: true,
      error: `找不到项目“${raw}”。请使用已注册的项目名、别名或本机绝对路径；不要猜测路径。`,
    }
  }

  async describe(): Promise<string> {
    const records = await this.list()
    if (records.length === 0) {
      return '## 已注册项目\n当前没有已注册项目。可以请用户私聊使用 /project add <名称> <绝对路径> 登记本机 Git 仓库。'
    }
    const lines = ['## 已注册项目（仅本人私聊可用）']
    for (const record of records) {
      const aliases = record.aliases.length ? `（别名：${record.aliases.join('、')}）` : ''
      lines.push(
        `- ${record.name}${aliases} 路径：${record.path} · 默认后端：${record.defaultBackend}${
          record.description ? ` · 说明：${record.description}` : ''
        }`,
      )
    }
    lines.push('只有用户明确指定项目或引用当前会话已明确使用的项目时才可复用；不要猜测相似名称。')
    return lines.join('\n')
  }

  private find(
    state: Map<string, ProjectRecord>,
    input: string,
  ): ProjectRecord | undefined {
    const target = normalizeName(input)
    for (const record of state.values()) {
      if (
        normalizeName(record.name) === target ||
        record.aliases.some((alias) => normalizeName(alias) === target)
      ) {
        return record
      }
    }
    return undefined
  }

  private async saveMap(
    current: Map<string, ProjectRecord>,
    record: ProjectRecord,
  ): Promise<void> {
    const next = new Map(current)
    next.set(record.name, record)
    await this.persist(next)
    this.state = next
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation, operation)
    this.queue = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  private async load(): Promise<Map<string, ProjectRecord>> {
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
      throw new ProjectFileError(this.filePath)
    }
    if (!Array.isArray(parsed)) throw new ProjectFileError(this.filePath)
    const state = new Map<string, ProjectRecord>()
    const labels = new Set<string>()
    for (const value of parsed) {
      const record = parseProject(value)
      if (!record) throw new ProjectFileError(this.filePath)
      for (const label of [record.name, ...record.aliases]) {
        const normalized = normalizeName(label)
        if (labels.has(normalized)) throw new ProjectFileError(this.filePath)
        labels.add(normalized)
      }
      state.set(record.name, record)
    }
    this.state = state
    return this.state
  }

  private async persist(state: Map<string, ProjectRecord>): Promise<void> {
    const directory = path.dirname(this.filePath)
    const temporary = path.join(
      directory,
      `.${path.basename(this.filePath)}.${process.pid}.${randomUUID()}.tmp`,
    )
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const records = [...state.values()].sort((left, right) =>
      left.name.localeCompare(right.name),
    )
    try {
      await writeFile(temporary, `${JSON.stringify(records, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
      })
      await rename(temporary, this.filePath)
    } catch (error) {
      await rm(temporary, { force: true })
      throw error
    }
  }
}
