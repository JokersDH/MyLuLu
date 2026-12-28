import { lstat, mkdir, open, readdir, realpath, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

export const MAX_SKILL_CHARS = 8_000
const MAX_SKILL_FILE_BYTES = 512 * 1024
const METADATA_PROBE_BYTES = 4_096
const SKILL_FILENAME = 'SKILL.md'
const SKILL_NAME_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N}_-]{0,63}$/u

export interface SkillSummary {
  name: string
  purpose: string
  type?: string
  aliases?: string[]
}

export interface SkillDocument extends SkillSummary {
  body: string
  truncated: boolean
  chars: number
}

export type SkillReadResult =
  | { ok: true; skill: SkillDocument }
  | { ok: false; error: string }

function isValidSkillName(name: string): boolean {
  return SKILL_NAME_PATTERN.test(name)
}

function isInside(rootReal: string, targetReal: string): boolean {
  return targetReal === rootReal || targetReal.startsWith(`${rootReal}${path.sep}`)
}

function parseMetadata(text: string, fallbackName: string): SkillSummary {
  const purposeMatch = /^(?:用途|Purpose|Description)\s*[:：]\s*(.+)$/im.exec(text)
  const typeMatch = /^(?:类型|Type)\s*[:：]\s*(.+)$/im.exec(text)
  const aliasMatch = /^(?:别名|Aliases?)\s*[:：]\s*(.+)$/im.exec(text)
  let purpose = (purposeMatch?.[1] ?? '').trim()
  if (!purpose) {
    const line = text
      .split('\n')
      .map((item) => item.trim())
      .find(
        (item) =>
          item &&
          !item.startsWith('#') &&
          !/^(?:用途|Purpose|Description|类型|Type|输入|步骤|输出)\s*[:：]/i.test(item),
      )
    purpose = (line ?? '').slice(0, 120)
  }
  const rawType = (typeMatch?.[1] ?? '').trim()
  let type: string | undefined
  if (rawType) {
    if (rawType.includes('项目')) type = '项目'
    else if (rawType.includes('对话') || rawType.toLowerCase().includes('chat')) type = '对话'
    else type = rawType.slice(0, 20)
  }
  const aliases = (aliasMatch?.[1] ?? '')
    .split(/[,，、]/)
    .map((item) => item.trim())
    .filter((item) => item && item.length <= 64)
  return {
    name: fallbackName,
    purpose: purpose || '（未提供用途）',
    ...(type ? { type } : {}),
    ...(aliases.length ? { aliases } : {}),
  }
}

async function readPrefix(filePath: string, limit: number): Promise<string> {
  const handle = await open(filePath, 'r')
  try {
    const buffer = Buffer.alloc(limit)
    const { bytesRead } = await handle.read(buffer, 0, limit, 0)
    return buffer.subarray(0, bytesRead).toString('utf8')
  } finally {
    await handle.close()
  }
}

/**
 * Disk-backed skills under $BOT_HOME/skills/<name>/SKILL.md. Nothing is cached:
 * edits are visible on the next discovery or read. Every path is checked with
 * realpath so symlinks cannot escape the skills root.
 */
export class SkillStore {
  constructor(private readonly rootDirectory: string) {}

  get root(): string {
    return this.rootDirectory
  }

  /**
   * Install bundled example skills without overwriting user files. Directory
   * symlinks and non-directories are never followed or replaced.
   */
  async ensureBundled(bundledRoot: string): Promise<void> {
    await mkdir(this.rootDirectory, { recursive: true, mode: 0o700 })
    const rootStat = await lstat(this.rootDirectory)
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return

    let entries
    try {
      entries = await readdir(bundledRoot, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !isValidSkillName(entry.name)) continue
      const bundledFile = path.join(bundledRoot, entry.name, SKILL_FILENAME)
      let content: string
      try {
        content = await readPrefix(bundledFile, MAX_SKILL_CHARS * 4)
      } catch {
        continue
      }
      if (!content.trim()) continue
      const destinationDirectory = path.join(this.rootDirectory, entry.name)
      let directoryStat
      try {
        directoryStat = await lstat(destinationDirectory)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') continue
        await mkdir(destinationDirectory, { recursive: true, mode: 0o700 })
        directoryStat = await lstat(destinationDirectory)
      }
      if (directoryStat.isSymbolicLink() || !directoryStat.isDirectory()) continue
      const destinationFile = path.join(destinationDirectory, SKILL_FILENAME)
      try {
        await lstat(destinationFile)
        continue
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') continue
      }
      try {
        await writeFile(destinationFile, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      } catch {
        // Concurrent creation or an unwritable user file must not overwrite it.
      }
    }
  }

  async list(): Promise<SkillSummary[]> {
    let rootReal: string
    try {
      rootReal = await realpath(this.rootDirectory)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      return []
    }
    let entries
    try {
      entries = await readdir(this.rootDirectory, { withFileTypes: true })
    } catch {
      return []
    }
    const summaries: SkillSummary[] = []
    for (const entry of entries) {
      if (!isValidSkillName(entry.name)) continue
      const resolved = await this.resolveSkillFile(entry.name)
      if (!resolved.ok) continue
      const directoryReal = await this.skillDirectoryReal(entry.name)
      if (!directoryReal || !isInside(rootReal, directoryReal)) continue
      if (resolved.realFile !== path.join(directoryReal, SKILL_FILENAME)) continue
      try {
        const prefix = await readPrefix(resolved.realFile, METADATA_PROBE_BYTES)
        if (!prefix.trim()) continue
        summaries.push(parseMetadata(prefix, entry.name))
      } catch {
        // Unreadable or malformed skill directories are skipped in discovery.
      }
    }
    return summaries.sort((left, right) => left.name.localeCompare(right.name))
  }

  async read(name: string): Promise<SkillReadResult> {
    const trimmed = name.trim()
    if (!isValidSkillName(trimmed)) {
      return { ok: false, error: '技能名称无效。技能名只能包含文字、数字、连字符和下划线。' }
    }
    let rootReal: string
    try {
      rootReal = await realpath(this.rootDirectory)
    } catch {
      return { ok: false, error: `技能不存在：${trimmed}。` }
    }
    const resolved = await this.resolveSkillFile(trimmed)
    if (!resolved.ok) return { ok: false, error: resolved.error }
    const directoryReal = await this.skillDirectoryReal(trimmed)
    if (
      !directoryReal ||
      !isInside(rootReal, directoryReal) ||
      resolved.realFile !== path.join(directoryReal, SKILL_FILENAME)
    ) {
      return { ok: false, error: `技能 ${trimmed} 指向技能目录之外，已拒绝读取。` }
    }
    let fileStat
    try {
      fileStat = await stat(resolved.realFile)
    } catch {
      return { ok: false, error: `技能不存在：${trimmed}。` }
    }
    if (!fileStat.isFile()) return { ok: false, error: `技能 ${trimmed} 的 SKILL.md 不是普通文件。` }
    let body = ''
    let truncated = false
    try {
      if (fileStat.size <= MAX_SKILL_FILE_BYTES) {
        const handle = await open(resolved.realFile, 'r')
        try {
          const buffer = Buffer.alloc(Math.min(fileStat.size, MAX_SKILL_CHARS * 4 + 4))
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
          body = buffer.subarray(0, bytesRead).toString('utf8')
        } finally {
          await handle.close()
        }
      } else {
        body = await readPrefix(resolved.realFile, MAX_SKILL_CHARS * 4 + 4)
        truncated = true
      }
    } catch {
      return { ok: false, error: `技能 ${trimmed} 无法读取。` }
    }
    if (!body.trim()) return { ok: false, error: `技能 ${trimmed} 的 SKILL.md 为空。` }
    const characters = Array.from(body)
    if (characters.length > MAX_SKILL_CHARS) {
      body = characters.slice(0, MAX_SKILL_CHARS).join('')
      truncated = true
    }
    const metadata = parseMetadata(body, trimmed)
    return {
      ok: true,
      skill: {
        ...metadata,
        body,
        truncated,
        chars: Array.from(body).length,
      },
    }
  }

  async describe(): Promise<string> {
    const summaries = await this.list()
    if (summaries.length === 0) {
      return '## 本地技能\n当前没有可用技能。用户可以在 $BOT_HOME/skills/<name>/SKILL.md 添加本地技能。'
    }
    const lines = ['## 本地技能（仅名称与用途，正文按需读取）']
    for (const skill of summaries) {
      lines.push(
        `- ${skill.name}${skill.type ? `【${skill.type}】` : ''}：${skill.purpose}`,
      )
    }
    return lines.join('\n')
  }

  private async skillDirectoryReal(name: string): Promise<string | undefined> {
    try {
      return await realpath(path.join(this.rootDirectory, name))
    } catch {
      return undefined
    }
  }

  private async resolveSkillFile(
    name: string,
  ): Promise<{ ok: true; realFile: string } | { ok: false; error: string }> {
    const candidate = path.join(this.rootDirectory, name, SKILL_FILENAME)
    let realFile: string
    try {
      realFile = await realpath(candidate)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { ok: false, error: `技能不存在：${name}。` }
      }
      return { ok: false, error: `技能 ${name} 无法访问，可能是无效链接。` }
    }
    return { ok: true, realFile }
  }
}
