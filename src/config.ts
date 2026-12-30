import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

export interface FeishuCredentials {
  appId: string
  appSecret: string
}

export class MissingConfigError extends Error {
  readonly missing: string[]

  constructor(missing: string[]) {
    super(`缺少必需配置：${missing.join('、')}`)
    this.name = 'MissingConfigError'
    this.missing = missing
  }
}

export class CredentialFileError extends Error {
  readonly filePath: string

  constructor(filePath: string, reason: string) {
    super(`飞书凭证文件不可用：${filePath}。${reason}`)
    this.name = 'CredentialFileError'
    this.filePath = filePath
  }
}

function readCredentialFile(filePath: string): Partial<FeishuCredentials> {
  let stat
  try {
    stat = statSync(filePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw new CredentialFileError(filePath, '无法读取该文件。')
  }
  if (!stat.isFile()) {
    throw new CredentialFileError(filePath, '该路径不是普通文件。')
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new CredentialFileError(filePath, '文件权限过宽，请运行 chmod 600 后重试。')
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'))
  } catch {
    throw new CredentialFileError(
      filePath,
      '格式无效（需要包含 appId 和 appSecret 的 JSON）。',
    )
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new CredentialFileError(
      filePath,
      '格式无效（需要包含 appId 和 appSecret 的 JSON）。',
    )
  }

  const record = parsed as Record<string, unknown>
  const appId = typeof record.appId === 'string' ? record.appId.trim() : ''
  const appSecret = typeof record.appSecret === 'string' ? record.appSecret.trim() : ''
  if (!appId || !appSecret) {
    throw new CredentialFileError(
      filePath,
      '格式无效（需要包含 appId 和 appSecret 的 JSON）。',
    )
  }
  return { appId, appSecret }
}

export function loadFeishuCredentials(
  env: NodeJS.ProcessEnv = process.env,
  credentialFile?: string,
): FeishuCredentials {
  const envAppId = env.FEISHU_APP_ID?.trim()
  const envAppSecret = env.FEISHU_APP_SECRET?.trim()
  const fromFile =
    credentialFile && (!envAppId || !envAppSecret)
      ? readCredentialFile(credentialFile)
      : {}
  const appId = envAppId || fromFile.appId
  const appSecret = envAppSecret || fromFile.appSecret
  const missing: string[] = []

  if (!appId) missing.push('FEISHU_APP_ID')
  if (!appSecret) missing.push('FEISHU_APP_SECRET')
  if (missing.length > 0 || !appId || !appSecret) {
    throw new MissingConfigError(missing)
  }

  return { appId, appSecret }
}

export type BotMode = 'echo' | 'dsh'

export interface DshSettings {
  dshHome: string
  workingDirectory: string
  profile: string
  command: string
  timeoutMs: number
  workerWorktreeRoot: string
  workerCommand: string
  workerTimeoutMs: number
  workerDshHome: string
  workerDshProfile: string
}

export function parseMode(argv: string[]): BotMode {
  if (argv.length === 0) return 'dsh'
  if (argv.length === 1 && argv[0] === '--mode=echo') return 'echo'
  if (argv.length === 1 && argv[0] === '--mode=dsh') return 'dsh'
  if (argv.length === 2 && argv[0] === '--mode' && argv[1] === 'echo') return 'echo'
  if (argv.length === 2 && argv[0] === '--mode' && argv[1] === 'dsh') return 'dsh'
  throw new Error('无法识别启动模式，请使用 npm start 或 npm run start:echo。')
}

function expandHome(value: string, homeDirectory: string): string {
  if (value === '~') return homeDirectory
  if (value.startsWith('~/')) return path.join(homeDirectory, value.slice(2))
  return path.resolve(value)
}

export function resolveBotHome(
  env: NodeJS.ProcessEnv = process.env,
  homeDirectory: string = homedir(),
): string {
  const configured = env.BOT_HOME?.trim()
  return expandHome(configured || '~/.mylulu', homeDirectory)
}

export function feishuCredentialFile(
  env: NodeJS.ProcessEnv = process.env,
  homeDirectory: string = homedir(),
): string {
  return path.join(resolveBotHome(env, homeDirectory), 'feishu-credentials.json')
}

export function loadDshSettings(
  env: NodeJS.ProcessEnv = process.env,
  homeDirectory: string = homedir(),
): DshSettings {
  const workingDirectory = resolveBotHome(env, homeDirectory)
  const configuredWorkerTimeout = Number(env.WORKER_TIMEOUT_MS)
  return {
    dshHome: path.join(homeDirectory, '.dsh', 'mylulu-bot'),
    workingDirectory,
    profile: 'mylulu-bot',
    command: 'dsh',
    timeoutMs: 120_000,
    workerWorktreeRoot: expandHome(
      env.WORKER_WORKTREE_ROOT?.trim() || path.join(workingDirectory, 'worktrees'),
      homeDirectory,
    ),
    workerCommand: env.CODEX_COMMAND?.trim() || 'codex',
    workerTimeoutMs:
      Number.isFinite(configuredWorkerTimeout) && configuredWorkerTimeout > 0
        ? Math.floor(configuredWorkerTimeout)
        : 30 * 60_000,
    workerDshHome: path.join(homeDirectory, '.dsh', 'mylulu-worker'),
    workerDshProfile: 'mylulu-worker',
  }
}

export type ComputerAccessMode = 'enabled' | 'disabled'

export interface ComputerSettings {
  accessMode: ComputerAccessMode
  workingRoot: string
  dshHome: string
  profile: string
  commandTimeoutMs: number
}

/**
 * Computer Executor has its own access mode, default working root and DSH
 * profile. It never reuses or modifies the desktop/acp/headless profiles or
 * the Coordinator's DSH_HOME.
 */
export function loadComputerSettings(
  env: NodeJS.ProcessEnv = process.env,
  homeDirectory: string = homedir(),
): ComputerSettings {
  const rawMode = env.COMPUTER_ACCESS_MODE?.trim().toLowerCase()
  const accessMode: ComputerAccessMode =
    rawMode === 'disabled' ||
    rawMode === 'off' ||
    rawMode === 'false' ||
    rawMode === '0'
      ? 'disabled'
      : 'enabled'
  const configuredTimeout = Number(env.COMPUTER_COMMAND_TIMEOUT_MS)
  return {
    accessMode,
    workingRoot: expandHome(
      env.COMPUTER_WORKING_ROOT?.trim() || homeDirectory,
      homeDirectory,
    ),
    dshHome: path.join(homeDirectory, '.dsh', 'mylulu-computer'),
    profile: 'mylulu-computer',
    commandTimeoutMs:
      Number.isFinite(configuredTimeout) && configuredTimeout > 0
        ? Math.floor(configuredTimeout)
        : 10 * 60_000,
  }
}
