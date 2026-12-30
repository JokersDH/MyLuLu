import { constants } from 'node:fs'
import {
  access,
  mkdir,
  readdir,
  readFile,
  realpath,
  stat,
  writeFile,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { WorkerProcess, sanitizedWorkerEnv } from './process.js'
import {
  WorkerError,
  WorkerRunError,
  type ComputerOperation,
  type WorkerBackend,
  type WorkerHandle,
  type WorkerResult,
  type WorkerSpec,
} from './types.js'

const DEFAULT_KILL_GRACE_MS = 1_000
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024
const MAX_LIST_ENTRIES = 300
const MAX_READ_BYTES = 128 * 1024
const SHELL_NAMES = new Set([
  'sh',
  'bash',
  'zsh',
  'fish',
  'csh',
  'tcsh',
  'ksh',
  'dash',
  'cmd',
  'cmd.exe',
  'powershell',
  'powershell.exe',
  'pwsh',
  'env',
  'xargs',
])

export interface ComputerSettingsLike {
  defaultWorkingRoot?: string
  homeDirectory?: string
  env?: NodeJS.ProcessEnv
}

export interface ResolveWorkingDirectoryOptions {
  workingRoot: string
  homeDirectory?: string
}

export interface ComputerBackendOptions {
  workingRoot?: string
  env?: NodeJS.ProcessEnv
  killGraceMs?: number
  commandTimeoutMs?: number
  maxOutputBytes?: number
  homeDirectory?: string
  dshHome?: string
  profile?: string
}

function homeOf(homeDirectory?: string): string {
  return homeDirectory || process.env.HOME || os.homedir()
}

function expandHome(input: string, homeDirectory = homeOf()): string {
  if (input === '~') return homeDirectory
  if (input.startsWith('~/')) return path.join(homeDirectory, input.slice(2))
  return input
}

function isWithin(root: string, target: string): boolean {
  const relative = path.relative(root, target)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

async function realDirectory(target: string, label = '目录'): Promise<string> {
  let resolved: string
  try {
    resolved = await realpath(target)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') {
      throw new WorkerError('computer', `${label}不存在：${target}`)
    }
    throw new WorkerError('computer', `${label}无法访问：${target}`)
  }
  try {
    const info = await stat(resolved)
    if (!info.isDirectory()) {
      throw new WorkerError('computer', `目标不是目录：${target}`)
    }
    await access(resolved, constants.R_OK | constants.X_OK)
  } catch (error) {
    if (error instanceof WorkerError) throw error
    throw new WorkerError('computer', `${label}无法访问：${target}`)
  }
  return resolved
}

/**
 * Resolve a user-selected Computer working directory.
 *
 * `workingRoot` is the default resolution root for relative paths and `~`.
 * An explicitly supplied absolute path is allowed outside that root, because
 * the user authorized that directory for this Ticket. Relative traversal and
 * symlink escapes outside `workingRoot` are rejected, and every target must
 * exist and be an accessible real directory.
 */
export async function resolveComputerWorkDirectory(
  input: string,
  options: ResolveWorkingDirectoryOptions,
): Promise<string> {
  const trimmed = input.trim()
  if (!trimmed) {
    throw new WorkerError('computer', '请指定要操作的目录。')
  }
  const home = homeOf(options.homeDirectory)
  const expanded = expandHome(trimmed, home)
  if (path.isAbsolute(expanded)) {
    return await realDirectory(expanded)
  }
  let root: string
  try {
    root = await realDirectory(options.workingRoot, '允许的工作根目录')
  } catch (error) {
    if (error instanceof WorkerError) throw error
    throw new WorkerError('computer', '无法解析允许的工作根目录。')
  }
  const lexical = path.resolve(root, expanded)
  if (!isWithin(root, lexical)) {
    throw new WorkerError('computer', '路径超出允许范围：不允许使用目录穿越访问工作根目录之外的路径。')
  }
  const resolved = await realDirectory(lexical)
  if (!isWithin(root, resolved)) {
    throw new WorkerError('computer', '路径超出允许范围：符号链接指向了工作根目录之外。')
  }
  return resolved
}

/** Resolve one operation path relative to the Ticket working directory. */
export async function resolveComputerOperationPath(
  workDirectory: string,
  input: string,
  mode: 'existing' | 'write',
): Promise<string> {
  if (!input.trim()) {
    throw new WorkerError('computer', '操作缺少路径。')
  }
  const root = await realDirectory(workDirectory)
  const expanded = expandHome(input.trim())
  const candidate = path.isAbsolute(expanded)
    ? path.resolve(expanded)
    : path.resolve(root, expanded)
  // Relative traversal is rejected lexically before touching the filesystem.
  // Absolute paths (which may use a symlinked alias such as /var vs
  // /private/var on macOS) are validated by realpath below instead.
  if (!path.isAbsolute(expanded) && !isWithin(root, candidate)) {
    throw new WorkerError('computer', '路径超出当前 Ticket 工作目录范围。')
  }
  if (mode === 'existing') {
    let resolved: string
    try {
      resolved = await realpath(candidate)
    } catch {
      throw new WorkerError('computer', `路径不存在或无法访问：${input}`)
    }
    if (!isWithin(root, resolved)) {
      throw new WorkerError('computer', '路径超出当前 Ticket 工作目录范围。')
    }
    return resolved
  }

  // For a new file, verify the nearest existing ancestor before creating any
  // directory so a symlinked parent cannot redirect a write outside the root.
  let ancestor = path.dirname(candidate)
  while (!(await pathExists(ancestor)) && ancestor !== path.dirname(ancestor)) {
    ancestor = path.dirname(ancestor)
  }
  let realAncestor: string
  try {
    realAncestor = await realpath(ancestor)
  } catch {
    throw new WorkerError('computer', `无法访问目标父目录：${path.dirname(input)}`)
  }
  if (!isWithin(root, realAncestor)) {
    throw new WorkerError('computer', '路径超出当前 Ticket 工作目录范围。')
  }
  if (await pathExists(candidate)) {
    const resolvedExisting = await realpath(candidate)
    if (!isWithin(root, resolvedExisting)) {
      throw new WorkerError('computer', '路径超出当前 Ticket 工作目录范围。')
    }
  }
  return candidate
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target)
    return true
  } catch {
    return false
  }
}

function operationKind(raw: Record<string, unknown>): string {
  const value = raw.op ?? raw.kind ?? raw.type ?? raw.action
  return typeof value === 'string'
    ? value.trim().toLowerCase().replace(/[_\-\s]/g, '')
    : ''
}

/** Normalize structured Computer operations from JSON/tool arguments. */
export function normalizeComputerOperations(raw: unknown): ComputerOperation[] {
  if (!Array.isArray(raw)) {
    throw new WorkerError('computer', 'Computer 操作计划必须是数组。')
  }
  const operations: ComputerOperation[] = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new WorkerError('computer', 'Computer 操作格式无效。')
    }
    const record = item as Record<string, unknown>
    const kind = operationKind(record)
    const pathValue =
      typeof record.path === 'string'
        ? record.path
        : typeof record.filePath === 'string'
          ? record.filePath
          : typeof record.dir === 'string'
            ? record.dir
            : typeof record.directory === 'string'
              ? record.directory
        : typeof record.target === 'string'
          ? record.target
          : undefined
    if (kind === 'list' || kind === 'listdir' || kind === 'listdirectory' || kind === 'ls') {
      operations.push({
        op: 'list',
        path: pathValue ?? '.',
        ...(record.recursive === true ? { recursive: true } : {}),
        ...(typeof record.maxEntries === 'number' ? { maxEntries: record.maxEntries } : {}),
      })
      continue
    }
    if (kind === 'read' || kind === 'readfile' || kind === 'cat' || kind === 'getfile') {
      if (!pathValue) throw new WorkerError('computer', '读取操作缺少文件路径。')
      operations.push({
        op: 'read',
        path: pathValue,
        ...(typeof record.maxBytes === 'number' ? { maxBytes: record.maxBytes } : {}),
      })
      continue
    }
    if (
      kind === 'write' ||
      kind === 'writefile' ||
      kind === 'create' ||
      kind === 'createfile'
    ) {
      if (!pathValue) throw new WorkerError('computer', '写入操作缺少文件路径。')
      const content = record.content
      if (typeof content !== 'string') {
        throw new WorkerError('computer', '写入操作需要字符串 content。')
      }
      operations.push({
        op: 'write',
        path: pathValue,
        content,
        ...(record.append === true ? { append: true } : {}),
        ...(record.createDirectories === false ? { createDirectories: false } : {}),
      })
      continue
    }
    if (
      kind === 'command' ||
      kind === 'exec' ||
      kind === 'execute' ||
      kind === 'run' ||
      kind === 'runcommand' ||
      kind === 'executecommand' ||
      kind === 'shell'
    ) {
      if (typeof record.command !== 'string' || !record.command.trim()) {
        throw new WorkerError('computer', '命令操作缺少 command。')
      }
      const args = record.args
      if (args !== undefined && (!Array.isArray(args) || !args.every((arg) => typeof arg === 'string'))) {
        throw new WorkerError('computer', '命令参数必须是字符串数组。')
      }
      operations.push({
        op: 'command',
        command: record.command.trim(),
        ...(args ? { args: [...args] } : {}),
        ...(typeof record.cwd === 'string' ? { cwd: record.cwd } : {}),
        ...(typeof record.timeoutMs === 'number' ? { timeoutMs: record.timeoutMs } : {}),
      })
      continue
    }
    throw new WorkerError('computer', `不支持的 Computer 操作：${kind || '未知'}。`)
  }
  return operations
}

function splitCommandLine(text: string): string[] {
  const result: string[] = []
  let current = ''
  let quote: '"' | "'" | undefined
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] ?? ''
    if (quote) {
      if (char === quote) {
        quote = undefined
      } else if (char === '\\' && quote === '"' && index + 1 < text.length) {
        index += 1
        current += text[index]
      } else {
        current += char
      }
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (/\s/.test(char)) {
      if (current) {
        result.push(current)
        current = ''
      }
      continue
    }
    current += char
  }
  if (quote) throw new WorkerError('computer', '命令引号不完整。')
  if (current) result.push(current)
  return result
}

function assertSafeCommand(command: string, args: string[] | undefined): {
  command: string
  args: string[]
} {
  const trimmed = command.trim()
  if (!trimmed) throw new WorkerError('computer', '命令不能为空。')
  let parts: string[]
  if (args !== undefined) {
    if (/\s/.test(trimmed)) {
      throw new WorkerError('computer', '命令和参数请分开提供，不能把整条 shell 命令交给 Computer Executor。')
    }
    parts = [trimmed, ...args]
  } else {
    if (/[;&|><`$()\n\r]/.test(trimmed)) {
      throw new WorkerError('computer', '命令包含 shell 运算符；请使用结构化 command + args，禁止自由拼接 shell。')
    }
    parts = splitCommandLine(trimmed)
  }
  const executable = parts[0]
  if (!executable) throw new WorkerError('computer', '命令不能为空。')
  const base = path.basename(executable).toLowerCase()
  if (SHELL_NAMES.has(base)) {
    throw new WorkerError('computer', '不允许通过 shell 解释器执行命令；请使用明确的可执行文件与参数。')
  }
  return { command: executable, args: parts.slice(1) }
}

function extractPathToken(text: string): string | undefined {
  const quoted = /[`"'“‘]([^`"'”’]+)[`"'”’]/.exec(text)
  if (quoted?.[1]) return quoted[1].trim()
  const absolute = /(~(?:\/[^\s，,。；;]+)?|\/(?:[^\s，,。；;]+))/.exec(text)
  if (absolute?.[1]) return absolute[1]
  const named = /([A-Za-z0-9_.-]+\.[A-Za-z0-9_-]+)/.exec(text)
  if (named?.[1]) return named[1]
  return undefined
}

/**
 * Small deterministic fallback for common natural-language instructions when
 * the Coordinator did not provide an explicit operations array. The model
 * still cannot submit arbitrary shell strings: commands go through the same
 * structured executable/args validator.
 */
export function operationsFromInstruction(instruction: string): ComputerOperation[] {
  const text = instruction.trim()
  if (!text) return []
  if (text.startsWith('[') || text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text) as unknown
      const list = Array.isArray(parsed)
        ? parsed
        : typeof parsed === 'object' && parsed !== null && Array.isArray((parsed as { operations?: unknown }).operations)
          ? ((parsed as { operations: unknown[] }).operations)
          : undefined
      if (list) return normalizeComputerOperations(list)
    } catch {
      // Fall through to natural-language heuristics.
    }
  }
  const clauses = text
    .split(/(?:，?\s*然后|；|;|。\s*(?=再|并|然后|读取|查看|运行|执行)|，?\s*(?=并读取|并汇报|再读取))/)
    .map((clause) => clause.trim())
    .filter(Boolean)
  const operations: ComputerOperation[] = []
  let lastWritten: string | undefined
  for (const clause of clauses) {
    if (/(列出|列目录|扫描目录|看看.{0,12}目录|查看.{0,12}(?:目录|文件列表)|list\s+(?:files|dir|directory))/i.test(clause)) {
      const pathToken = extractPathToken(clause.replace(/^.*?(?:列出|列目录|查看|扫描|list)|\b(?:目录|文件列表)\b/gi, ' ')) ?? '.'
      operations.push({ op: 'list', path: pathToken })
      continue
    }
    if (/(读取|读出|读取文件|read\s+file|cat\s+)/i.test(clause)) {
      const explicit = extractPathToken(clause.replace(/^.*?(?:读取|读出|read\s+file|cat\s+)/i, ' '))
      const target = explicit ?? lastWritten ?? '.'
      operations.push({ op: 'read', path: target })
      continue
    }
    if (/(运行|执行|run\s+|exec\s+)/i.test(clause)) {
      const backtick = /`([^`]+)`/.exec(clause)
      const commandText =
        backtick?.[1] ??
        clause.replace(/^.*?(?:运行|执行|run\s+|exec\s+)/i, '').replace(/[。.]$/, '').trim()
      if (commandText) operations.push({ op: 'command', command: commandText })
      continue
    }
    if (/(创建|新建|写入|写一个|create|write)/i.test(clause)) {
      let pathToken = extractPathToken(clause.replace(/^.*?(?:创建|新建|写入|写一个|create|write)/i, ' '))
      if (!pathToken || pathToken.endsWith('/')) pathToken = undefined
      const contentMatch =
        /(?:内容(?:为|是)?|写入(?:内容)?|写着|content\s*[:=]?)\s*[：:=]?\s*[`"'“‘]?([^`"'”’，,。；;]+)[`"'”’]?/.exec(clause)
      const content = contentMatch?.[1]?.trim() ?? ''
      if (!pathToken) pathToken = 'computer-result.txt'
      operations.push({ op: 'write', path: pathToken, content })
      lastWritten = pathToken
      continue
    }
  }
  if (operations.length === 0 && /(查看|看看|列出|list)/i.test(text)) {
    return [{ op: 'list', path: '.' }]
  }
  return operations
}

function limitText(text: string, maxBytes: number): string {
  const buffer = Buffer.from(text, 'utf8')
  if (buffer.length <= maxBytes) return text
  return `${buffer.subarray(0, maxBytes).toString('utf8')}\n…（输出已截断）`
}

function listLine(relative: string, kind: string): string {
  return `- ${relative}${kind === 'directory' ? '/' : ''}`
}

export class ComputerBackend implements WorkerBackend {
  readonly name = 'computer' as const
  private readonly workingRoot: string
  private readonly baseEnv: NodeJS.ProcessEnv
  private readonly killGraceMs: number
  private readonly commandTimeoutMs: number
  private readonly maxOutputBytes: number
  private readonly homeDirectory: string
  private readonly dshHome: string | undefined
  private readonly profile: string

  constructor(options: ComputerBackendOptions = {}) {
    this.homeDirectory = homeOf(options.homeDirectory)
    this.workingRoot = path.resolve(
      options.workingRoot || this.homeDirectory,
    )
    this.baseEnv = options.env ?? process.env
    this.killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS
    this.commandTimeoutMs = options.commandTimeoutMs ?? 10 * 60_000
    this.maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES
    this.dshHome = options.dshHome ? path.resolve(options.dshHome) : undefined
    this.profile = options.profile?.trim() || 'mylulu-computer'
    if (!Number.isFinite(this.killGraceMs) || this.killGraceMs < 0) {
      throw new RangeError('killGraceMs must be a non-negative finite number')
    }
    if (!Number.isFinite(this.commandTimeoutMs) || this.commandTimeoutMs <= 0) {
      throw new RangeError('commandTimeoutMs must be a positive finite number')
    }
  }

  async start(spec: WorkerSpec): Promise<WorkerHandle> {
    if (spec.accessMode !== 'computer' && spec.backend !== 'computer') {
      throw new WorkerRunError(
        'access-mode',
        'Computer Executor 只能以 computer accessMode 启动。',
      )
    }
    const workDirectory = await resolveComputerWorkDirectory(spec.workDirectory, {
      workingRoot: this.workingRoot,
      homeDirectory: this.homeDirectory,
    })
    let operations = spec.operations?.length
      ? normalizeComputerOperations(spec.operations)
      : operationsFromInstruction(spec.instruction)
    if (operations.length === 0 && /(日志|log)/i.test(spec.instruction)) {
      const entries = await readdir(workDirectory, { withFileTypes: true }).catch(
        () => [],
      )
      const logs = entries
        .filter((entry) => entry.isFile() && /\.log$/i.test(entry.name))
        .map((entry) => entry.name)
        .sort()
      operations = [
        { op: 'list', path: '.' },
        ...logs.map((name): ComputerOperation => ({ op: 'read', path: name })),
      ]
    }
    if (operations.length === 0) {
      throw new WorkerRunError(
        'invalid-plan',
        'Computer Executor 没有可执行的结构化操作；请说明列目录、读取、写入或本地命令。',
      )
    }

    let stopped = false
    let activeProcess: WorkerProcess | undefined
    let activeKillTimer: NodeJS.Timeout | undefined
    let activeTimedOut = false
    const changedPaths: string[] = []
    const commandResults: NonNullable<WorkerResult['commands']> = []
    const resultLines: string[] = [`工作目录：${workDirectory}`]

    const stop = (): void => {
      stopped = true
      if (activeProcess) activeProcess.stop(this.killGraceMs)
      if (activeKillTimer) clearTimeout(activeKillTimer)
    }

    const wait = async (): Promise<WorkerResult> => {
      const startedAt = Date.now()
      let totalCommands = 0
      for (const operation of operations) {
        if (stopped) {
          throw new WorkerRunError('stopped', 'Computer 任务已停止。')
        }
        if (operation.op === 'list') {
          const target = await resolveComputerOperationPath(
            workDirectory,
            operation.path ?? '.',
            'existing',
          )
          const targetInfo = await stat(target)
          if (!targetInfo.isDirectory()) {
            throw new WorkerRunError('computer', `不是目录：${operation.path ?? '.'}`)
          }
          const maxEntries = Math.min(
            Math.max(1, operation.maxEntries ?? MAX_LIST_ENTRIES),
            MAX_LIST_ENTRIES,
          )
          const entries = await readdir(target, { withFileTypes: true })
          const relativeTarget = path.relative(workDirectory, target) || '.'
          const shown = entries
            .sort((left, right) => left.name.localeCompare(right.name))
            .slice(0, maxEntries)
          const lines = shown.map((entry) =>
            listLine(path.join(relativeTarget, entry.name), entry.isDirectory() ? 'directory' : 'file'),
          )
          if (entries.length > maxEntries) {
            lines.push(`…（共 ${entries.length} 项，仅显示前 ${maxEntries} 项）`)
          }
          resultLines.push(
            `[list] ${relativeTarget}\n${lines.length > 0 ? lines.join('\n') : '（空目录）'}`,
          )
          continue
        }
        if (operation.op === 'read') {
          const target = await resolveComputerOperationPath(workDirectory, operation.path, 'existing')
          const info = await stat(target)
          if (!info.isFile()) {
            throw new WorkerRunError('computer', `不是文件：${operation.path}`)
          }
          const maxBytes = Math.min(
            Math.max(1, operation.maxBytes ?? MAX_READ_BYTES),
            MAX_READ_BYTES,
          )
          const content = await readFile(target, 'utf8')
          const shown = limitText(content, maxBytes)
          const relativeTarget = path.relative(workDirectory, target) || path.basename(target)
          resultLines.push(`[read] ${relativeTarget}\n${shown}`)
          continue
        }
        if (operation.op === 'write') {
          const target = await resolveComputerOperationPath(workDirectory, operation.path, 'write')
          if (operation.createDirectories !== false) {
            await mkdir(path.dirname(target), { recursive: true, mode: 0o700 })
          }
          // Validate the real parent after creation too, so no symlink race or
          // intermediate link can escape the Ticket working directory.
          const realParent = await realpath(path.dirname(target))
          const root = await realDirectory(workDirectory)
          if (!isWithin(root, realParent)) {
            throw new WorkerRunError('computer', '路径超出当前 Ticket 工作目录范围。')
          }
          const data = operation.content
          if (operation.append) {
            await writeFile(target, data, { encoding: 'utf8', flag: 'a' })
          } else {
            await writeFile(target, data, { encoding: 'utf8', flag: 'w' })
          }
          const relativeTarget = path.relative(workDirectory, target)
          if (!changedPaths.includes(relativeTarget)) changedPaths.push(relativeTarget)
          resultLines.push(
            `[write] ${relativeTarget}（${operation.append ? '追加' : '写入'}，${Buffer.byteLength(data, 'utf8')} 字节）`,
          )
          continue
        }
        if (operation.op === 'command') {
          const safe = assertSafeCommand(operation.command, operation.args)
          const cwdInput = operation.cwd ?? '.'
          const cwd = await resolveComputerOperationPath(workDirectory, cwdInput, 'existing')
          const cwdInfo = await stat(cwd)
          if (!cwdInfo.isDirectory()) {
            throw new WorkerRunError('computer', `命令工作目录不是目录：${cwdInput}`)
          }
          const timeoutMs = operation.timeoutMs ?? this.commandTimeoutMs
          if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
            throw new WorkerRunError('computer', '命令超时时间无效。')
          }
          let stdout = ''
          let stderr = ''
          let commandProcess: WorkerProcess
          try {
            commandProcess = new WorkerProcess({
              command: safe.command,
              args: safe.args,
              cwd,
              env: {
                ...sanitizedWorkerEnv(this.baseEnv),
                ...(this.dshHome ? { DSH_HOME: this.dshHome } : {}),
                DSH_PROFILE: this.profile,
              },
              stdio: ['ignore', 'pipe', 'pipe'],
            })
          } catch {
            throw new WorkerRunError(
              'spawn',
              `无法启动本地命令：${safe.command}。`,
            )
          }
          activeProcess = commandProcess
          commandProcess.child.stdout?.setEncoding('utf8')
          commandProcess.child.stderr?.setEncoding('utf8')
          commandProcess.child.stdout?.on('data', (chunk: string) => {
            if (Buffer.byteLength(stdout) < this.maxOutputBytes) stdout += chunk
          })
          commandProcess.child.stderr?.on('data', (chunk: string) => {
            if (Buffer.byteLength(stderr) < this.maxOutputBytes) stderr += chunk
          })
          activeTimedOut = false
          activeKillTimer = setTimeout(() => {
            activeTimedOut = true
            commandProcess.stop(this.killGraceMs)
          }, timeoutMs)
          activeKillTimer.unref?.()
          const exit = await commandProcess.wait()
          if (activeKillTimer) clearTimeout(activeKillTimer)
          activeKillTimer = undefined
          activeProcess = undefined
          totalCommands += 1
          const commandDisplay = [safe.command, ...safe.args].join(' ')
          const stdoutShown = limitText(stdout, this.maxOutputBytes)
          commandResults.push({
            command: safe.command,
            args: safe.args,
            exitCode: exit.code,
            ...(activeTimedOut ? { timedOut: true } : {}),
            ...(stdoutShown ? { stdout: stdoutShown } : {}),
          })
          resultLines.push(
            [
              `[command] ${commandDisplay}`,
              `退出码：${exit.code === null ? '无' : exit.code}${exit.signal ? `，信号 ${exit.signal}` : ''}${activeTimedOut ? '（超时）' : ''}`,
              ...(stdoutShown ? [`stdout:\n${stdoutShown}`] : []),
              ...(stderr.trim() ? [`stderr:\n${limitText(stderr, this.maxOutputBytes)}`] : []),
            ].join('\n'),
          )
          if (stopped) {
            throw new WorkerRunError('stopped', 'Computer 任务已停止。')
          }
          if (activeTimedOut) {
            throw new WorkerRunError('timeout', `本地命令超时（${timeoutMs}ms），已终止进程组。`)
          }
          if (exit.spawnError) {
            throw new WorkerRunError('spawn', `无法启动本地命令：${safe.command}。`)
          }
          if (exit.code !== 0 || exit.signal !== null) {
            throw new WorkerRunError(
              'exit',
              exit.code !== null
                ? `本地命令失败（退出码 ${exit.code}）：${safe.command}`
                : `本地命令异常结束：${safe.command}`,
            )
          }
          continue
        }
      }
      if (stopped) {
        throw new WorkerRunError('stopped', 'Computer 任务已停止。')
      }
      resultLines.push('', '修改摘要：')
      resultLines.push(
        changedPaths.length > 0
          ? changedPaths.map((item) => `- ${item}`).join('\n')
          : '- 未修改文件',
      )
      resultLines.push(
        '命令测试结果：',
        totalCommands > 0
          ? commandResults
              .map(
                (command) =>
                  `- ${[command.command, ...command.args].join(' ')}（退出码 ${command.exitCode ?? '无'}${command.timedOut ? '，超时' : ''}）`,
              )
              .join('\n')
          : '- 未执行本地命令',
      )
      return {
        result: resultLines.join('\n'),
        workerSessionId: `computer-${spec.taskId}-${Date.now().toString(36)}`,
        workDirectory,
        ...(changedPaths.length > 0 ? { changedPaths } : {}),
        ...(commandResults.length > 0 ? { commands: commandResults } : {}),
      }
    }

    return {
      async stop() {
        stop()
      },
      wait,
    }
  }
}

export { WorkerProcess }
