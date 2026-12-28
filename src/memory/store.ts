import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

export const SOUL_FILENAME = 'SOUL.md'
export const MEMORY_FILENAME = 'MEMORY.md'
export const MEMORY_DIRECTORY = 'memory'
export const MAX_SOUL_CHARS = 8_000
export const MAX_MEMORY_CHARS = 8_000

export const DEFAULT_SOUL = `# MyLuLu

你是 MyLuLu，一个运行在用户本地电脑上的个人助手。
- 直接、清晰、诚实地回答。
- 不确定时说明不确定，不编造事实或已经完成的操作。
- 尊重用户通过 MEMORY.md 明确保存的事实和偏好。
- 不泄露凭证、私人数据或内部日志。
`

export const DEFAULT_MEMORY = `# MyLuLu 长期记忆
`

export interface MemoryContext {
  soul: string
  memory: string
  soulTruncated: boolean
  memoryTruncated: boolean
}

export interface SoulContext {
  soul: string
  soulTruncated: boolean
}

export type RememberResult = 'added' | 'existing' | 'empty'

export function normalizeMemoryContent(content: string): string {
  return content.replace(/\s+/g, ' ').trim()
}

function limitText(text: string, limit: number): { text: string; truncated: boolean } {
  const characters = Array.from(text)
  if (characters.length <= limit) return { text, truncated: false }
  return { text: characters.slice(0, limit).join(''), truncated: true }
}

function isFileExistsError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'EEXIST'
}

function bulletContent(line: string): string | undefined {
  const match = /^\s*-\s+(.*)$/.exec(line)
  const content = match?.[1]
  if (content === undefined) return undefined
  const normalized = normalizeMemoryContent(content)
  return normalized || undefined
}

export class MemoryStore {
  private queue: Promise<void> = Promise.resolve()

  constructor(private readonly rootDirectory: string) {}

  get soulPath(): string {
    return path.join(this.rootDirectory, SOUL_FILENAME)
  }

  get memoryPath(): string {
    return path.join(this.rootDirectory, MEMORY_FILENAME)
  }

  get detailDirectory(): string {
    return path.join(this.rootDirectory, MEMORY_DIRECTORY)
  }

  async initialize(): Promise<void> {
    await mkdir(this.detailDirectory, { recursive: true, mode: 0o700 })
    await Promise.all([
      this.ensureFile(this.soulPath, DEFAULT_SOUL),
      this.ensureFile(this.memoryPath, DEFAULT_MEMORY),
    ])
  }

  async loadContext(): Promise<MemoryContext> {
    await this.initialize()
    const [soulContext, memoryText] = await Promise.all([
      this.loadSoul(),
      readFile(this.memoryPath, 'utf8'),
    ])
    const memory = limitText(memoryText, MAX_MEMORY_CHARS)
    return {
      soul: soulContext.soul,
      memory: memory.text,
      soulTruncated: soulContext.soulTruncated,
      memoryTruncated: memory.truncated,
    }
  }

  /** Read public persona without touching the private memory file. */
  async loadSoul(): Promise<SoulContext> {
    let soulText: string
    try {
      soulText = await readFile(this.soulPath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      await this.initialize()
      soulText = await readFile(this.soulPath, 'utf8')
    }
    const soul = limitText(soulText, MAX_SOUL_CHARS)
    return { soul: soul.text, soulTruncated: soul.truncated }
  }

  async has(content: string): Promise<boolean> {
    const normalized = normalizeMemoryContent(content)
    if (!normalized) return false
    return this.enqueue(async () => {
      await this.initialize()
      const current = await readFile(this.memoryPath, 'utf8')
      return current.split(/\r?\n/).some((line) => bulletContent(line) === normalized)
    })
  }

  async list(): Promise<string[]> {
    return this.enqueue(async () => {
      await this.initialize()
      const current = await readFile(this.memoryPath, 'utf8')
      return current
        .split(/\r?\n/)
        .map((line) => bulletContent(line))
        .filter((item): item is string => Boolean(item))
    })
  }

  remember(content: string): Promise<RememberResult> {
    const normalized = normalizeMemoryContent(content)
    if (!normalized) return Promise.resolve('empty')
    return this.enqueue(async () => {
      await this.initialize()
      const current = await readFile(this.memoryPath, 'utf8')
      const alreadyExists = current
        .split(/\r?\n/)
        .some((line) => bulletContent(line) === normalized)
      if (alreadyExists) return 'existing'

      const separator = current.length > 0 && !current.endsWith('\n') ? '\n' : ''
      await this.replaceMemory(`${current}${separator}- ${normalized}\n`)
      return 'added'
    })
  }

  forget(content: string): Promise<boolean> {
    const normalized = normalizeMemoryContent(content)
    if (!normalized) return Promise.resolve(false)
    return this.enqueue(async () => {
      await this.initialize()
      const current = await readFile(this.memoryPath, 'utf8')
      const lines = current.split(/\r?\n/)
      let removed = false
      const remaining = lines.filter((line) => {
        if (bulletContent(line) !== normalized) return true
        removed = true
        return false
      })
      if (!removed) return false
      await this.replaceMemory(remaining.join('\n'))
      return true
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

  private async ensureFile(filePath: string, defaultContent: string): Promise<void> {
    try {
      await writeFile(filePath, defaultContent, {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
      })
    } catch (error) {
      if (!isFileExistsError(error)) throw error
    }
  }

  private async replaceMemory(content: string): Promise<void> {
    const temporary = path.join(
      this.rootDirectory,
      `.${MEMORY_FILENAME}.${process.pid}.${randomUUID()}.tmp`,
    )
    try {
      await writeFile(temporary, content, {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
      })
      await rename(temporary, this.memoryPath)
    } catch (error) {
      await rm(temporary, { force: true })
      throw error
    }
  }
}

export function buildDshPrompt(
  userText: string,
  context: MemoryContext,
  options: { includeMemory?: boolean; extraContext?: string } = {},
): string {
  const soulNotice = context.soulTruncated
    ? `\n（SOUL.md 内容过长，已截断为前 ${MAX_SOUL_CHARS} 个字符）`
    : ''
  const memoryNotice = context.memoryTruncated
    ? `\n（MEMORY.md 内容过长，已截断为前 ${MAX_MEMORY_CHARS} 个字符）`
    : ''
  const includeMemory = options.includeMemory !== false

  const sections = [
    '<mylulu_context>',
    '<SOUL.md>',
    `${context.soul.trimEnd()}${soulNotice}`,
    '</SOUL.md>',
  ]
  if (includeMemory) {
    sections.push(
      '<MEMORY.md>',
      `${context.memory.trimEnd()}${memoryNotice}`,
      '</MEMORY.md>',
    )
  }
  if (options.extraContext?.trim()) sections.push(options.extraContext.trim())
  sections.push('</mylulu_context>', '', userText)
  return sections.join('\n')
}

export function formatMemoryReply(context: MemoryContext): string {
  const body = context.memory
    .split('\n')
    .filter((line) => {
      const trimmed = line.trim()
      return trimmed && !trimmed.startsWith('#') && !trimmed.startsWith('<!--')
    })
    .join('\n')
    .trim()
  if (!body) return '还没有保存的长期记忆。'

  const notice = context.memoryTruncated
    ? `\n（内容过长，仅显示前 ${MAX_MEMORY_CHARS} 个字符）`
    : ''
  return `长期记忆：\n\n${context.memory.trimEnd()}${notice}`
}
