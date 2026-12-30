import { constants } from 'node:fs'
import { access, copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createDshAsk } from './agents/dsh/index.js'
import {
  AttachmentStore,
  DEFAULT_MAX_ATTACHMENT_BYTES,
} from './attachments/store.js'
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
  loadComputerSettings,
  loadDshSettings,
  loadFeishuCredentials,
  parseMode,
  resolveBotHome,
  type BotMode,
  type ComputerSettings,
  type DshSettings,
  type FeishuCredentials,
} from './config.js'
import { MemoryStore } from './memory/store.js'
import { ProjectStore } from './projects/registry.js'
import { SkillStore } from './skills/store.js'
import {
  createDshHandler,
  createEchoHandler,
  type DshRuntimeDeps,
} from './runtime/bot.js'
import { InstanceLock } from './runtime/lock.js'
import { ConversationQueue } from './runtime/conversation-queue.js'
import { ConversationContextStore } from './runtime/conversation-context.js'
import { BusinessOperations } from './runtime/operations.js'
import { createSessionStore } from './runtime/session.js'
import { FeishuTaskNotifier } from './runtime/task-notifier.js'
import {
  Outbox,
  createOutboxTaskNotifier,
  createOutboxTransport,
  scheduleReceiptKey,
} from './runtime/outbox.js'
import {
  TaskCardActions,
  type TaskReplyTarget,
  type TaskTransport,
} from './runtime/task-card.js'
import { createScheduleExecutor } from './schedules/executor.js'
import { Scheduler } from './schedules/scheduler.js'
import { ScheduleStore } from './schedules/store.js'
import { defaultTimeZone } from './schedules/time.js'
import { ToolActionLedger } from './tools/action-ledger.js'
import { ActionGuard } from './tools/action-guard.js'
import { createDshIntentReviewer } from './tools/intent-reviewer.js'
import { CoordinatorToolRuntime } from './tools/runtime.js'
import { CodexWorkerBackend } from './workers/codex.js'
import { ComputerBackend } from './workers/computer.js'
import { DshComputerBackend } from './workers/dsh-computer.js'
import { WorkerDispatcher } from './workers/dispatcher.js'
import { DshWorkerBackend } from './workers/dsh.js'
import { TaskStore } from './workers/store.js'

export type AsyncIncomingHandler = IncomingHandler & {
  shutdown?: () => Promise<void>
  attachTransport?: (transport: TaskTransport, outbox?: Outbox) => Promise<void> | void
  handleCardAction?: (data: unknown) => Promise<unknown> | unknown
  attachmentRoot?: string
  attachmentMaxBytes?: number
  /** When set, runChannel creates one durable Outbox for replies/tasks/schedules. */
  outboxFilePath?: string
}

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

async function ensureDerivedProfile(
  sourceHome: string,
  sourceProfile: string,
  targetHome: string,
  targetProfile: string,
): Promise<void> {
  const sourceDirectory = path.join(sourceHome, 'profiles', sourceProfile)
  const targetDirectory = path.join(targetHome, 'profiles', targetProfile)
  await mkdir(targetDirectory, { recursive: true, mode: 0o700 })
  for (const name of ['package.json', 'cordis.patch.yml', 'cordis.yml', 'pnpm-workspace.yaml']) {
    const source = path.join(sourceDirectory, name)
    const target = path.join(targetDirectory, name)
    try {
      await stat(source)
    } catch {
      continue
    }
    try {
      await stat(target)
      continue
    } catch {
      // Create the derived profile only when its file is missing. This keeps
      // local edits to the dedicated reviewer profile intact.
    }
    await copyFile(source, target)
  }
}

export async function prepareDshHandler(
  settings: DshSettings,
  logger?: ChannelLogger,
  computerSettings: ComputerSettings = loadComputerSettings(process.env),
): Promise<AsyncIncomingHandler> {
  await assertProfileReady(settings)
  await mkdir(settings.workingDirectory, { recursive: true, mode: 0o700 })
  const memory = new MemoryStore(settings.workingDirectory)
  await memory.initialize()
  const inboxRoot = path.join(settings.workingDirectory, 'inbox')
  const groupWorkingDirectory = path.join(settings.workingDirectory, 'public')
  await mkdir(groupWorkingDirectory, { recursive: true, mode: 0o700 })
  const attachments = new AttachmentStore(inboxRoot)
  await attachments.initialize()
  const codexBackend = new CodexWorkerBackend({
    resultRoot: path.join(settings.workingDirectory, 'worker-results'),
    command: settings.workerCommand,
  })
  const dshBackend = new DshWorkerBackend({
    dshHome: settings.workerDshHome,
    profile: settings.workerDshProfile,
    command: settings.command,
  })
  const computerBackend = new ComputerBackend({
    workingRoot: computerSettings.workingRoot,
    commandTimeoutMs: computerSettings.commandTimeoutMs,
    dshHome: computerSettings.dshHome,
    profile: computerSettings.profile,
  })
  const dshComputerBackend = new DshComputerBackend({
    dshHome: computerSettings.dshHome,
    profile: computerSettings.profile,
    command: settings.command,
    workingRoot: computerSettings.workingRoot,
    reportGuidance: true,
  })
  const workers = new WorkerDispatcher({
    taskStore: new TaskStore(path.join(settings.workingDirectory, 'tasks.json')),
    worktreeRoot: settings.workerWorktreeRoot,
    backends: [codexBackend, dshBackend, computerBackend, dshComputerBackend],
    timeoutMs: settings.workerTimeoutMs,
    computerWorkingRoot: computerSettings.workingRoot,
    computerAccessMode: computerSettings.accessMode,
    onComplete: async (task) => {
      logger?.info(`Worker 任务完成：${task.id} ${task.backend} ${task.status}`)
    },
  })
  await workers.initialize()

  const sessions = createSessionStore(path.join(settings.workingDirectory, 'sessions.json'))
  // Load early so a corrupt file fails startup with its recovery instructions.
  await sessions.get('__mylulu_startup_probe__')
  const conversationContext = new ConversationContextStore(
    path.join(settings.workingDirectory, 'contexts.json'),
  )
  await conversationContext.get('__mylulu_startup_probe__')
  const projects = new ProjectStore(path.join(settings.workingDirectory, 'projects.json'))
  await projects.list()

  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  const skills = new SkillStore(path.join(settings.workingDirectory, 'skills'))
  await skills.ensureBundled(path.join(projectRoot, 'resources', 'skills'))
  const plainAsk = createDshAsk({
    dshHome: settings.dshHome,
    workingDirectory: settings.workingDirectory,
    command: settings.command,
    profile: settings.profile,
    timeoutMs: settings.timeoutMs,
    commandArgs: [
      '--patch',
      path.join(projectRoot, 'resources', 'dsh', 'coordinator-plain.patch.yml'),
    ],
  })
  const plainPatch = await readFile(
    path.join(projectRoot, 'resources', 'dsh', 'coordinator-plain.patch.yml'),
    'utf8',
  )
  const toolsPluginPath = path.join(projectRoot, 'dsh-plugins', 'mylulu-tools', 'lib', 'index.js')
  await access(toolsPluginPath, constants.R_OK)
  const toolsOverlay = [
    plainPatch.trimEnd(),
    '- insert:',
    '    - id: mylulu-tools',
    `      name: ${JSON.stringify(toolsPluginPath)}`,
    '',
  ].join('\n')
  const toolsOverlayDirectory = path.join(settings.workingDirectory, 'dsh')
  await mkdir(toolsOverlayDirectory, { recursive: true, mode: 0o700 })
  const toolsOverlayPath = path.join(toolsOverlayDirectory, 'coordinator-tools.patch.yml')
  await writeFile(toolsOverlayPath, toolsOverlay, { encoding: 'utf8', mode: 0o600 })
  const ask = createDshAsk({
    dshHome: settings.dshHome,
    workingDirectory: settings.workingDirectory,
    command: settings.command,
    profile: settings.profile,
    timeoutMs: settings.timeoutMs,
    commandArgs: ['--patch', toolsOverlayPath],
  })
  const reviewerDshHome = path.join(path.dirname(settings.dshHome), 'mylulu-reviewer')
  await ensureDerivedProfile(
    settings.dshHome,
    settings.profile,
    reviewerDshHome,
    'mylulu-reviewer',
  )
  const reviewAsk = createDshAsk({
    dshHome: reviewerDshHome,
    workingDirectory: settings.workingDirectory,
    command: settings.command,
    profile: 'mylulu-reviewer',
    timeoutMs: settings.timeoutMs,
    commandArgs: [
      '--patch',
      path.join(projectRoot, 'resources', 'dsh', 'coordinator-plain.patch.yml'),
    ],
  })
  const intentReviewer = createDshIntentReviewer(reviewAsk, logger)
  const conversationQueue = new ConversationQueue()
  const baseDeps: DshRuntimeDeps = {
    ask,
    plainAsk,
    sessions,
    memory,
    workers,
    conversationQueue,
    groupWorkingDirectory,
    conversationContext,
    projects,
    skills,
    ...(logger ? { logger } : {}),
  }
  const timezone = defaultTimeZone()
  const scheduler = new Scheduler({
    store: new ScheduleStore(path.join(settings.workingDirectory, 'schedules.json')),
    executor: createScheduleExecutor(baseDeps),
    defaultTimezone: timezone,
    ...(logger ? { logger } : {}),
  })
  const actionLedger = new ToolActionLedger(
    path.join(settings.workingDirectory, 'tool-actions.json'),
  )
  const actionGuard = new ActionGuard(actionLedger)
  const operations = new BusinessOperations({
    workers,
    schedules: scheduler,
    projects,
    skills,
    context: conversationContext,
    sessions,
    ledger: actionLedger,
    actionGuard,
    computerWorkingRoot: computerSettings.workingRoot,
    computerAccessMode: computerSettings.accessMode,
    ...(logger ? { logger } : {}),
  })
  baseDeps.operations = operations
  baseDeps.actionLedger = actionLedger
  baseDeps.actionGuard = actionGuard
  const toolRuntime = new CoordinatorToolRuntime({
    workers,
    schedules: scheduler,
    memory,
    timezone,
    context: conversationContext,
    projects,
    skills,
    ledger: actionLedger,
    actionGuard,
    operations,
    intentReviewer,
    computerWorkingRoot: computerSettings.workingRoot,
    computerAccessMode: computerSettings.accessMode,
    ...(logger ? { logger } : {}),
  })
  await toolRuntime.start()
  baseDeps.toolRuntime = toolRuntime
  const handler = createDshHandler({
    ...baseDeps,
    schedules: scheduler,
    scheduleTimezone: timezone,
  })
  let cardActions: TaskCardActions | undefined
  return Object.assign(handler, {
    shutdown: async () => {
      scheduler.stop()
      attachments.stopCleanup()
      await workers.shutdown()
      await scheduler.waitForIdle()
      await toolRuntime.close()
    },
    attachTransport: async (transport: TaskTransport, outbox?: Outbox) => {
      workers.setNotifier(
        outbox
          ? createOutboxTaskNotifier(outbox)
          : new FeishuTaskNotifier(transport),
      )
      cardActions = new TaskCardActions(workers, transport, logger)
      attachments.startCleanup()
      const sendTargetText = transport.sendTargetText
      await scheduler.start((chatId, text, target, context) => {
        if (outbox) {
          const replyTarget: TaskReplyTarget = { chatId, ...(target ?? {}) }
          const key =
            context?.scheduleId && context.trigger
              ? scheduleReceiptKey(context.scheduleId, context.trigger)
              : undefined
          return outbox
            .replyText(replyTarget, text, key ? { key } : {})
            .then(() => undefined)
        }
        if (sendTargetText) {
          return sendTargetText({ chatId, ...(target ?? {}) }, text)
        }
        return transport.sendText(chatId, text)
      })
    },
    handleCardAction: async (data: unknown) => {
      if (!cardActions) return {}
      return cardActions.handle(data)
    },
    attachmentRoot: inboxRoot,
    attachmentMaxBytes: DEFAULT_MAX_ATTACHMENT_BYTES,
    outboxFilePath: path.join(settings.workingDirectory, 'outbox.json'),
  })
}

export async function runChannel(
  credentials: FeishuCredentials,
  handler: AsyncIncomingHandler,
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

  const outboxRef: { current?: Outbox } = {}
  const handlerForChannel: IncomingHandler = async (message, fallbackSend) => {
    let sequence = 0
    const sendText: SendText = async (chatId, text) => {
      const outbox = outboxRef.current
      if (!outbox) {
        await fallbackSend(chatId, text)
        return
      }
      sequence += 1
      const target: TaskReplyTarget = {
        chatId,
        ...(message.chatType === 'group' ? { chatType: 'group' as const } : {}),
        ...(message.threadId ? { threadId: message.threadId } : {}),
        ...(message.messageId ? { sourceMessageId: message.messageId } : {}),
      }
      // A stable key per source message and reply sequence makes an ordinary
      // reply idempotent across retries/restarts and keeps it separate from
      // task notifications.
      await outbox.replyText(target, text, {
        key: `reply:${message.messageId}:${sequence}`,
      })
    }
    await handler(message, sendText)
  }

  const channel = channelFactory(credentials, handlerForChannel, {
    logger,
    onTask: trackTask,
    onCardAction: (data: unknown) => handler.handleCardAction?.(data) ?? {},
    ...(handler.attachmentRoot ? { attachmentRoot: handler.attachmentRoot } : {}),
    ...(handler.attachmentMaxBytes === undefined
      ? {}
      : { attachmentMaxBytes: handler.attachmentMaxBytes }),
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
  let outbox: Outbox | undefined
  try {
    await channel.start()
    const sendTargetText = async (
      target: TaskReplyTarget,
      text: string,
    ): Promise<void> => {
      if (target.chatType === 'group' && target.sourceMessageId && channel.replyText) {
        await channel.replyText(
          target.sourceMessageId,
          text,
          Boolean(target.threadId),
        )
        return
      }
      await channel.sendText(target.chatId, text)
    }
    const transport: TaskTransport = {
      sendText: (chatId, text) => channel.sendText(chatId, text),
      sendTargetText,
      sendTaskText: async (task, text) => {
        await sendTargetText(task, text)
      },
    }
    const sendCard = channel.sendCard
    if (sendCard) transport.sendCard = (chatId, card) => sendCard(chatId, card)
    const updateCard = channel.updateCard
    if (updateCard) transport.updateCard = (messageId, card) => updateCard(messageId, card)
    const replyCard = channel.replyCard
    if (sendCard || replyCard) {
      transport.sendTaskCard = async (task, card) => {
        if (task.chatType === 'group' && task.sourceMessageId && replyCard) {
          return replyCard(task.sourceMessageId, card, Boolean(task.threadId))
        }
        if (sendCard) return sendCard(task.chatId, card)
        throw new Error('当前通道不支持任务卡片')
      }
    }
    if (handler.outboxFilePath) {
      outbox = new Outbox({
        filePath: handler.outboxFilePath,
        transport: createOutboxTransport(transport),
      })
      await outbox.initialize()
      await outbox.start()
      outboxRef.current = outbox
    }
    await handler.attachTransport?.(transport, outbox)
    logger.info(`MyLuLu 已启动（${mode === 'echo' ? '回声模式' : 'DSH 正式模式'}）`)
    await stopped
    while (inFlight.size > 0) {
      await Promise.allSettled([...inFlight])
    }
    try {
      await handler.shutdown?.()
    } catch {
      logger.warn('停止 Worker 任务失败')
    }
    outbox?.stop()
    logger.info('MyLuLu 已停止')
  } finally {
    outbox?.stop()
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
    const lock = new InstanceLock(path.join(resolveBotHome(process.env), 'mylulu.lock'))
    await lock.acquire()
    try {
      if (mode === 'echo') {
        await runChannel(credentials, createEchoHandler(), mode)
        return
      }

      const handler = await prepareDshHandler(loadDshSettings(process.env), console)
      await runChannel(credentials, handler, mode)
    } finally {
      await lock.release()
    }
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
