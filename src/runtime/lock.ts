import { mkdir, open, readFile, rm } from 'node:fs/promises'
import path from 'node:path'

interface LockOwner {
  pid: number
  startedAt?: string
}

export class InstanceLockError extends Error {
  readonly filePath: string
  readonly pid: number | undefined

  constructor(filePath: string, pid?: number) {
    super(
      pid === undefined
        ? `无法获取 MyLuLu 单实例锁：${filePath}。请确认没有其他实例在运行。`
        : `已有 MyLuLu 实例在运行（PID ${pid}），本次未启动第二个监听进程。请先停止已有实例；如确认该进程已退出，可删除锁文件 ${filePath} 后重试。`,
    )
    this.name = 'InstanceLockError'
    this.filePath = filePath
    this.pid = pid
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export class InstanceLock {
  private acquired = false

  constructor(readonly filePath: string) {}

  async acquire(): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 })
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const handle = await open(this.filePath, 'wx', 0o600)
        try {
          await handle.writeFile(
            `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`,
            'utf8',
          )
        } finally {
          await handle.close()
        }
        this.acquired = true
        return
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        const owner = await this.readOwner()
        if (owner?.pid !== undefined && isProcessAlive(owner.pid)) {
          throw new InstanceLockError(this.filePath, owner.pid)
        }
        await rm(this.filePath, { force: true })
      }
    }
    throw new InstanceLockError(this.filePath)
  }

  async release(): Promise<void> {
    if (!this.acquired) return
    this.acquired = false
    const owner = await this.readOwner()
    if (owner?.pid !== process.pid) return
    await rm(this.filePath, { force: true })
  }

  private async readOwner(): Promise<LockOwner | undefined> {
    let text: string
    try {
      text = await readFile(this.filePath, 'utf8')
    } catch {
      return undefined
    }
    try {
      const parsed: unknown = JSON.parse(text)
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
      const record = parsed as Record<string, unknown>
      if (typeof record.pid !== 'number' || !Number.isInteger(record.pid)) return undefined
      return { pid: record.pid }
    } catch {
      return undefined
    }
  }
}
