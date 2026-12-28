import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

export interface ToolActionResult {
  ok: boolean
  [key: string]: unknown
}

export interface ToolActionEntry {
  at: string
  result: ToolActionResult
  target?: string
}

interface LedgerEntry extends ToolActionEntry {}

export class ToolActionFileError extends Error {
  readonly filePath: string

  constructor(filePath: string) {
    super(
      `工具操作记录损坏：${filePath}。原文件未修改；为避免重复执行副作用，工具操作已暂停，请先备份并移走该文件后重启。`,
    )
    this.name = 'ToolActionFileError'
    this.filePath = filePath
  }
}

function parseLedger(text: string, filePath: string): Map<string, LedgerEntry> {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new ToolActionFileError(filePath)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ToolActionFileError(filePath)
  }
  const state = new Map<string, LedgerEntry>()
  for (const [key, value] of Object.entries(parsed)) {
    if (!key.trim() || typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new ToolActionFileError(filePath)
    }
    const entry = value as Record<string, unknown>
    if (
      typeof entry.at !== 'string' ||
      !entry.at.trim() ||
      typeof entry.result !== 'object' ||
      entry.result === null ||
      Array.isArray(entry.result)
    ) {
      throw new ToolActionFileError(filePath)
    }
    if (entry.target !== undefined && typeof entry.target !== 'string') {
      throw new ToolActionFileError(filePath)
    }
    state.set(key, {
      at: entry.at,
      result: entry.result as ToolActionResult,
      ...(typeof entry.target === 'string' ? { target: entry.target } : {}),
    })
  }
  return state
}

/**
 * Durable idempotency ledger for side-effecting coordinator tools. Callers key
 * entries by runtime-bound conversation scope, source message and stable
 * action, then store the material target separately for conflict detection.
 */
export class ToolActionLedger {
  private state: Map<string, LedgerEntry> | undefined
  private queue: Promise<void> = Promise.resolve()

  constructor(private readonly filePath: string) {}

  async get(key: string): Promise<ToolActionResult | undefined> {
    const entry = (await this.load()).get(key)
    return entry ? { ...entry.result } : undefined
  }

  async getEntry(key: string): Promise<ToolActionEntry | undefined> {
    const entry = (await this.load()).get(key)
    if (!entry) return undefined
    return {
      at: entry.at,
      result: { ...entry.result },
      ...(entry.target !== undefined ? { target: entry.target } : {}),
    }
  }

  async set(
    key: string,
    result: ToolActionResult,
    options: { target?: string } = {},
  ): Promise<void> {
    await this.enqueue(async () => {
      const current = await this.load()
      const next = new Map(current)
      next.set(key, {
        at: new Date().toISOString(),
        result: { ...result },
        ...(options.target !== undefined ? { target: options.target } : {}),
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

  private async load(): Promise<Map<string, LedgerEntry>> {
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
    this.state = parseLedger(text, this.filePath)
    return this.state
  }

  private async persist(state: Map<string, LedgerEntry>): Promise<void> {
    const directory = path.dirname(this.filePath)
    const temporary = path.join(
      directory,
      `.${path.basename(this.filePath)}.${process.pid}.${randomUUID()}.tmp`,
    )
    await mkdir(directory, { recursive: true, mode: 0o700 })
    try {
      await writeFile(temporary, `${JSON.stringify(Object.fromEntries(state), null, 2)}\n`, {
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
