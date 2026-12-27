import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

export interface Sessions {
  get(chatId: string): Promise<string | undefined>
  set(chatId: string, sessionId: string): Promise<void>
  clear(chatId: string): Promise<void>
}

export class SessionFileError extends Error {
  readonly filePath: string

  constructor(filePath: string) {
    super(
      `会话文件损坏：${filePath}。原文件未修改；请先备份并移走该文件后重启，再重新建立会话。`,
    )
    this.name = 'SessionFileError'
    this.filePath = filePath
  }
}

function readState(text: string, filePath: string): Map<string, string> {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new SessionFileError(filePath)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new SessionFileError(filePath)
  }

  const state = new Map<string, string>()
  for (const [chatId, sessionId] of Object.entries(parsed)) {
    if (!chatId.trim() || typeof sessionId !== 'string' || !sessionId.trim()) {
      throw new SessionFileError(filePath)
    }
    state.set(chatId, sessionId)
  }
  return state
}

export class SessionStore implements Sessions {
  private state: Map<string, string> | undefined
  private queue: Promise<void> = Promise.resolve()

  constructor(private readonly filePath: string) {}

  get(chatId: string): Promise<string | undefined> {
    return this.enqueue(async () => (await this.load()).get(chatId))
  }

  set(chatId: string, sessionId: string): Promise<void> {
    if (!chatId.trim() || !sessionId.trim()) {
      return Promise.reject(new TypeError('chatId and sessionId must not be blank'))
    }
    return this.enqueue(async () => {
      const current = await this.load()
      if (current.get(chatId) === sessionId) return
      const next = new Map(current)
      next.set(chatId, sessionId)
      await this.persist(next)
      this.state = next
    })
  }

  clear(chatId: string): Promise<void> {
    return this.enqueue(async () => {
      const current = await this.load()
      if (!current.has(chatId)) return
      const next = new Map(current)
      next.delete(chatId)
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

  private async load(): Promise<Map<string, string>> {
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

    this.state = readState(text, this.filePath)
    return this.state
  }

  private async persist(state: Map<string, string>): Promise<void> {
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

export function createSessionStore(filePath: string): SessionStore {
  return new SessionStore(filePath)
}
