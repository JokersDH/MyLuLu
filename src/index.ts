import { constants } from 'node:fs'
import { access, mkdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createDshAsk } from './agents/dsh/index.js'
import {
  createFeishuChannel,
  type ChannelLogger,
  type FeishuChannel,
  type FeishuChannelOptions,
  type Incoming,
  type IncomingHandler,
  type SendText,
} from './channels/feishu.js'
import {
  MissingConfigError,
  feishuCredentialFile,
  loadDshSettings,
  loadFeishuCredentials,
  parseMode,
  type BotMode,
  type DshSettings,
  type FeishuCredentials,
} from './config.js'
import { createDshHandler, createEchoHandler } from './runtime/bot.js'
import { createSessionStore } from './runtime/session.js'

type AsyncIncomingHandler = (message: Incoming, sendText: SendText) => Promise<void>

export type ChannelFactory = (
  credentials: FeishuCredentials,
  handler: IncomingHandler,
  options: FeishuChannelOptions,
) => FeishuChannel

export interface SignalSource {
  on(signal: 'SIGINT' | 'SIGTERM', listener: () => void): unknown
  removeListener(signal: 'SIGINT' | 'SIGTERM', listener: () => void): unknown
}

async function assertProfileReady(settings: DshSettings): Promise<void> {
  const profileDirectory = path.join(settings.dshHome, 'profiles', settings.profile)
  const requiredFiles = ['package.json', 'cordis.patch.yml']
  try {
    await Promise.all(
      requiredFiles.map((name) => access(path.join(profileDirectory, name), constants.R_OK)),
    )
  } catch {
    throw new Error(
      `未找到可用的专用 DSH profile：${profileDirectory}。请按 README 的说明初始化 ${settings.profile}。`,
    )
  }
}

export async function prepareDshHandler(
  settings: DshSettings,
  logger?: ChannelLogger,
): Promise<AsyncIncomingHandler> {
  await assertProfileReady(settings)
  await mkdir(settings.workingDirectory, { recursive: true, mode: 0o700 })

  const sessions = createSessionStore(path.join(settings.workingDirectory, 'sessions.json'))
  // Load early so a corrupt file fails startup with its recovery instructions.
  await sessions.get('__mylulu_startup_probe__')

  const ask = createDshAsk({
    dshHome: settings.dshHome,
    workingDirectory: settings.workingDirectory,
    command: settings.command,
    profile: settings.profile,
    timeoutMs: settings.timeoutMs,
  })
  return createDshHandler({ ask, sessions, ...(logger ? { logger } : {}) })
}

export async function runChannel(
  credentials: FeishuCredentials,
  handler: IncomingHandler,
  mode: BotMode,
  logger: ChannelLogger = console,
  channelFactory: ChannelFactory = createFeishuChannel,
  signals: SignalSource = process,
): Promise<void> {
  const inFlight = new Set<Promise<void>>()
  const trackTask = (task: Promise<void>): void => {
    inFlight.add(task)
    const remove = (): void => {
      inFlight.delete(task)
    }
    void task.then(remove, remove)
  }

  const channel = channelFactory(credentials, handler, {
    logger,
    onTask: trackTask,
  })
  let requestStop!: () => void
  let stopping = false
  const stopped = new Promise<void>((resolve) => {
    requestStop = () => {
      if (stopping) return
      stopping = true
      logger.info('正在停止 MyLuLu…')
      channel.close()
      resolve()
    }
  })

  signals.on('SIGINT', requestStop)
  signals.on('SIGTERM', requestStop)
  try {
    await channel.start()
    logger.info(`MyLuLu 已启动（${mode === 'echo' ? '回声模式' : 'DSH 正式模式'}）`)
    await stopped
    while (inFlight.size > 0) {
      await Promise.allSettled([...inFlight])
    }
    logger.info('MyLuLu 已停止')
  } finally {
    signals.removeListener('SIGINT', requestStop)
    signals.removeListener('SIGTERM', requestStop)
    channel.close()
  }
}

function printStartupError(error: unknown): void {
  if (error instanceof MissingConfigError) {
    console.error(`配置错误：${error.message}。请设置环境变量后重试。`)
    return
  }
  if (error instanceof Error) {
    console.error(`MyLuLu 启动失败：${error.message}`)
    return
  }
  console.error('MyLuLu 启动失败。')
}

async function main(): Promise<void> {
  try {
    const mode = parseMode(process.argv.slice(2))
    const credentials = loadFeishuCredentials(process.env, feishuCredentialFile(process.env))

    if (mode === 'echo') {
      await runChannel(credentials, createEchoHandler(), mode)
      return
    }

    const handler = await prepareDshHandler(loadDshSettings(process.env), console)
    await runChannel(credentials, handler, mode)
  } catch (error) {
    printStartupError(error)
    process.exitCode = 1
  }
}

const isEntry =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isEntry) {
  void main()
}
