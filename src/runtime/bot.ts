import {
  DshError,
  type Ask,
  type DshAskCallOptions,
} from '../agents/dsh/index.js'
import type { StoredAttachment } from '../attachments/store.js'
import type {
  ChannelLogger,
  Incoming,
  IncomingHandler,
  SendText,
} from '../channels/feishu.js'
import {
  MemoryStore,
  buildDshPrompt,
  formatMemoryReply,
} from '../memory/store.js'
import { SessionFileError, type Sessions } from './session.js'
import type {
  ConversationContextStore,
  ConversationReferences,
} from './conversation-context.js'
import type { CoordinatorToolRuntime } from '../tools/runtime.js'
import type { ActionGuard } from '../tools/action-guard.js'
import type { ToolActionLedger } from '../tools/action-ledger.js'
import { BusinessOperations } from './operations.js'
import type { ToolTurnPolicy } from '../tools/bridge.js'
import type { ProjectStore } from '../projects/registry.js'
import { handleProjectCommand, isProjectCommand } from '../projects/commands.js'
import type { SkillStore } from '../skills/store.js'
import {
  SKILL_PRIVATE_REPLY,
  formatSkillList,
  isSkillCommand,
  parseSkillCommand,
  readSkillForCommand,
} from '../skills/commands.js'
import { ConversationQueue } from './conversation-queue.js'
import {
  candidateFromTask,
  tasksForDisplay,
  isCancellationText,
  selectCandidateFromText,
} from './candidate-selection.js'
import {
  conversationKey,
  scopeFromIncoming,
  type ConversationScope,
} from './scope.js'
import { WorkerError, type WorkerManager } from '../workers/codex.js'
import {
  TaskFileError,
  type WorkerBackendName,
} from '../workers/store.js'
import { TicketSubscriptionRouter } from '../tickets/router.js'
import { parseScheduleCommand } from '../schedules/commands.js'
import { formatScheduleSummary } from '../schedules/scheduler.js'
import { ScheduleFileError } from '../schedules/store.js'
import { ScheduleError, type ScheduleManager } from '../schedules/types.js'
import { defaultTimeZone } from '../schedules/time.js'
import {
  formatTaskList,
  formatTaskResult,
  formatTaskStarted,
  formatTaskStatus,
  formatWorkerStatus,
} from './worker-format.js'

export const ECHO_REPLY = '收到你的消息啦！'
export const NEW_CHAT_COMMAND = '/new'
export const NEW_CHAT_REPLY = '已开启新对话'
export const REFERENCE_CLEAR_FAILURE_REPLY = '清除会话引用失败，请稍后重试。'
export const GROUP_MEMORY_PRIVATE_REPLY =
  '群聊不读取或修改私人记忆，请私聊使用记忆命令。'
export const PROJECT_PRIVATE_REPLY = '项目操作请在私聊中使用'
const MEMORY_COMMAND_USAGE = {
  remember: '用法：/remember <内容>',
  forget: '用法：/forget <内容>',
}

const PENDING_ATTACHMENT_TTL_MS = 10 * 60 * 1000

function attachmentContext(attachments: StoredAttachment[]): string {
  if (attachments.length === 0) return ''
  const lines = [
    '本轮附件（已保存到本机 Bot Home，不在项目仓库；请使用以下本地路径读取）：',
    ...attachments.map(
      (attachment) =>
        `- ${attachment.kind === 'image' ? '图片' : '文件'}：${attachment.path}`,
    ),
  ]
  if (attachments.some((attachment) => attachment.kind === 'image')) {
    lines.push('图片附件请在回答中引用其本地路径。')
  }
  return lines.join('\n')
}

function withAttachmentContext(text: string, attachments?: StoredAttachment[]): string {
  if (!attachments?.length) return text
  return `${text.trim()}\n\n${attachmentContext(attachments)}`
}

export function createEchoHandler(): IncomingHandler {
  return async (message, sendText) => {
    await sendText(message.chatId, ECHO_REPLY)
  }
}

export interface DshRuntimeDeps {
  ask: Ask
  plainAsk?: Ask
  sessions: Sessions
  memory?: MemoryStore
  logger?: ChannelLogger
  workers?: WorkerManager
  schedules?: ScheduleManager
  scheduleTimezone?: string
  conversationQueue?: ConversationQueue
  groupWorkingDirectory?: string
  toolRuntime?: CoordinatorToolRuntime
  conversationContext?: ConversationContextStore
  projects?: ProjectStore
  skills?: SkillStore
  operations?: BusinessOperations
  actionGuard?: ActionGuard
  actionLedger?: ToolActionLedger
  ticketRouter?: TicketSubscriptionRouter
}

type WorkerCommand =
  | {
      kind: 'task'
      project: string
      instruction: string
      backend?: WorkerBackendName
      invalidBackend?: boolean
    }
  | { kind: 'status'; id?: string }
  | { kind: 'stop'; id?: string }
  | { kind: 'result'; id?: string }

function parseWorkerCommand(text: string): WorkerCommand | undefined {
  const match = /^\/(task|status|stop|result)(?:\s+([\s\S]*))?$/.exec(text)
  if (!match) return undefined
  const kind = match[1] as WorkerCommand['kind']
  const argument = (match[2] ?? '').trim()
  if (kind === 'task') {
    let body = argument
    let backend: WorkerBackendName | undefined
    const backendPrefix = /^--backend=(\S+)(?:\s+|$)/.exec(body)
    if (backendPrefix) {
      const value = backendPrefix[1]
      if (
        value === 'codex' ||
        value === 'dsh' ||
        value === 'computer' ||
        value === 'computer-dsh'
      ) {
        backend = value
        body = body.slice(backendPrefix[0].length).trim()
      } else {
        return { kind, project: '', instruction: '', invalidBackend: true }
      }
    }
    const divider = body.indexOf('::')
    return {
      kind,
      project: divider >= 0 ? body.slice(0, divider).trim() : '',
      instruction: divider >= 0 ? body.slice(divider + 2).trim() : '',
      ...(backend ? { backend } : {}),
    }
  }
  if (kind === 'status') {
    return argument ? { kind, id: argument } : { kind }
  }
  return argument ? { kind, id: argument } : { kind }
}

interface MemoryCommand {
  kind: 'remember' | 'forget'
  content: string
}

function parseMemoryCommand(text: string): MemoryCommand | undefined {
  const match = /^\/(remember|forget)(?:\s+([\s\S]*))?$/.exec(text.trim())
  if (!match) return undefined
  return {
    kind: match[1] as MemoryCommand['kind'],
    content: (match[2] ?? '').trim(),
  }
}

const RETRY_OR_NEW =
  '这轮没有拿到有效回答，请稍后重试；如果持续失败，请发送 /new 后重试。'

function dshFailureReply(error: unknown): string {
  if (!(error instanceof DshError)) return RETRY_OR_NEW

  switch (error.kind) {
    case 'timeout':
      return '这次回答超时了，请重试；如果持续失败，请发送 /new 后重试。'
    case 'spawn':
      return '无法启动本机 DSH，请检查本机安装和 mylulu-bot 配置后重试。'
    case 'missing-session':
    case 'session-mismatch':
      return 'DSH 会话状态异常，请发送 /new 后重试。'
    case 'missing-final':
    case 'empty-final':
    case 'protocol':
    case 'error-event':
    case 'exit':
      return RETRY_OR_NEW
  }
}

function sessionReadFailureReply(error: unknown): string {
  if (error instanceof SessionFileError) return error.message
  return '读取会话记录失败，本轮没有调用 DSH。请检查会话文件后重试。'
}

function sessionClearFailureReply(error: unknown): string {
  if (error instanceof SessionFileError) return `清除会话记录失败。${error.message}`
  return '清除会话记录失败，旧会话可能仍在；请稍后重试 /new。'
}

function sessionSaveFailureReply(): string {
  return '保存会话记录失败，本轮回答未发送。续聊可能仍沿用旧对话，请检查会话文件后重试。'
}

function workerFailureReply(error: unknown): string {
  if (error instanceof WorkerError || error instanceof TaskFileError) return error.message
  return 'Worker 操作失败，请稍后重试。'
}

function scheduleFailureReply(error: unknown): string {
  if (error instanceof ScheduleError || error instanceof ScheduleFileError) return error.message
  return '定时任务操作失败，请稍后重试。'
}

function safeErrorLabel(error: unknown): string {
  if (error instanceof DshError) {
    return error.code ? `DshError:${error.kind}:${error.code}` : `DshError:${error.kind}`
  }
  if (error instanceof SessionFileError) return 'SessionFileError'
  if (error instanceof WorkerError) return `WorkerError:${error.kind}`
  if (error instanceof TaskFileError) return 'TaskFileError'
  if (error instanceof ScheduleError) return 'ScheduleError'
  if (error instanceof ScheduleFileError) return 'ScheduleFileError'
  if (error instanceof Error) return error.name || 'Error'
  return typeof error
}

async function handleDshMessage(
  message: Incoming,
  sendText: SendText,
  deps: DshRuntimeDeps,
  pendingAttachments: Map<string, { items: StoredAttachment[]; at: number }>,
): Promise<void> {
  const { chatId } = message
  const scope = scopeFromIncoming(message)
  const sessionKey = conversationKey(scope)
  const trimmedText = message.text.trim()
  if (message.attachments?.length) {
    if (deps.conversationContext) {
      await deps.conversationContext
        .update(sessionKey, {
          recentAttachments: message.attachments.map((item) => ({
            ...item,
            at: new Date().toISOString(),
          })),
        })
        .catch(() => undefined)
    } else {
      pendingAttachments.set(sessionKey, {
        items: message.attachments,
        at: Date.now(),
      })
    }
  }

  if (isProjectCommand(trimmedText)) {
    if (message.chatType === 'group') {
      await sendText(chatId, PROJECT_PRIVATE_REPLY)
      return
    }
    if (!deps.projects) {
      await sendText(chatId, '项目注册表未启用。')
      return
    }
    const projectReply = await handleProjectCommand(trimmedText, deps.projects)
    await sendText(chatId, projectReply ?? '项目操作未返回结果。')
    return
  }

  if (isSkillCommand(trimmedText)) {
    if (message.chatType === 'group') {
      await sendText(
        chatId,
        trimmedText === '/skills' ? SKILL_PRIVATE_REPLY : PROJECT_PRIVATE_REPLY,
      )
      return
    }
    if (!deps.skills) {
      await sendText(chatId, '技能未启用。')
      return
    }
    const parsed = parseSkillCommand(trimmedText)
    if (!parsed) return
    if (parsed.kind === 'error') {
      await sendText(chatId, parsed.message)
      return
    }
    if (parsed.kind === 'list') {
      try {
        await sendText(chatId, formatSkillList(await deps.skills.list()))
      } catch (error) {
        deps.logger?.error(`读取技能列表失败：${safeErrorLabel(error)}`)
        await sendText(chatId, '读取技能列表失败，请稍后重试。')
      }
      return
    }
    try {
      const loaded = await readSkillForCommand(deps.skills, parsed.name)
      if (!loaded.ok) {
        await sendText(chatId, loaded.message)
        return
      }
      await runDshTurn(scope, parsed.requirement, deps, sendText, {
        allowTools: true,
        extraContext: loaded.prompt,
        userText: message.text,
        ...(loaded.skill.type === '项目'
          ? {}
          : { toolPolicy: { allowWorkerStart: false } }),
      })
    } catch (error) {
      deps.logger?.error(`技能调用失败：${safeErrorLabel(error)}`)
      await sendText(chatId, '技能调用失败，请稍后重试。')
    }
    return
  }

  const command = parseWorkerCommand(trimmedText)
  if (command) {
    if (message.chatType === 'group') {
      await sendText(chatId, PROJECT_PRIVATE_REPLY)
      return
    }
    if (!deps.workers) {
      await sendText(chatId, 'Worker 未启用。')
      return
    }
    try {
      if (command.kind === 'task') {
        if (command.invalidBackend) {
          await sendText(chatId, '不支持的 Worker 后端。可用：codex、dsh。')
          return
        }
        if (!command.project || !command.instruction) {
          await sendText(chatId, '用法：/task <项目路径> :: <任务描述>')
          return
        }
        let taskAttachments: StoredAttachment[] = message.attachments?.length
          ? message.attachments
          : []
        if (!taskAttachments.length && deps.conversationContext) {
          const references: ConversationReferences = await deps.conversationContext
            .get(sessionKey)
            .catch(() => ({} as ConversationReferences))
          const now = Date.now()
          taskAttachments = (references.recentAttachments ?? [])
            .filter((item) => {
              if (!item.at) return true
              const at = Date.parse(item.at)
              return Number.isFinite(at) && now - at <= PENDING_ATTACHMENT_TTL_MS
            })
            .map(({ kind, path, fileName, size }) => ({ kind, path, fileName, size }))
        } else if (!taskAttachments.length) {
          const pending = pendingAttachments.get(sessionKey)
          taskAttachments =
            pending && Date.now() - pending.at <= PENDING_ATTACHMENT_TTL_MS
              ? pending.items
              : []
          if (pending && taskAttachments.length > 0) {
            pendingAttachments.delete(sessionKey)
          }
        }
        if (taskAttachments.length > 0 && deps.conversationContext) {
          await deps.conversationContext.clearAttachments(sessionKey).catch(() => undefined)
        }
        const operations = deps.operations as BusinessOperations
        const outcome = await operations.startWorker({
          actor: { scope, sourceMessageId: message.messageId },
          projectInput: command.project,
          ...(command.backend ? { backend: command.backend } : {}),
          instruction: withAttachmentContext(command.instruction, taskAttachments),
          appendUserText: false,
        })
        if (!outcome.ok) {
          await sendText(chatId, outcome.error)
          return
        }
        if (outcome.replayed) {
          await sendText(
            chatId,
            `任务已存在：${outcome.task.id}（${formatWorkerStatus(outcome.task.status)}）`,
          )
        } else if (!deps.workers.startNotificationManaged) {
          await sendText(chatId, formatTaskStarted(outcome.task))
        }
        return
      }
      if (command.kind === 'status') {
        if (!command.id) {
          const tasks = await deps.workers.list(chatId, message.threadId)
          const shown = tasksForDisplay(tasks)
          if (deps.conversationContext) {
            await deps.conversationContext.update(sessionKey, {
              candidates: shown.map(candidateFromTask),
              pendingAction: {
                kind: 'task_select',
                action: 'worker_status',
                createdAt: new Date().toISOString(),
                candidateIds: shown.map(task => task.id),
              },
            })
          }
          await sendText(chatId, formatTaskList(shown, tasks.length))
          return
        }
        const task = await deps.workers.get(command.id, chatId, message.threadId)
        await sendText(chatId, task ? formatTaskStatus(task) : '没有找到这个任务。')
        return
      }
      if (!command.id) {
        await sendText(chatId, `用法：/${command.kind} <任务 ID>`)
        return
      }
      if (command.kind === 'stop') {
        const task = await deps.workers.stop(command.id, chatId, message.threadId)
        if (!task) {
          await sendText(chatId, '没有找到这个任务。')
        } else if (task.status === 'stopped') {
          await sendText(chatId, `已请求停止任务 ${task.id}。`)
        } else {
          await sendText(
            chatId,
            `任务 ${task.id} 已结束（${formatWorkerStatus(task.status)}），无需停止。`,
          )
        }
        return
      }
      await sendText(
        chatId,
        formatTaskResult(
          await deps.workers.get(command.id, chatId, message.threadId),
        ),
      )
    } catch (error) {
      deps.logger?.error(`Worker 操作失败：${safeErrorLabel(error)}`)
      await sendText(chatId, workerFailureReply(error))
    }
    return
  }

  const scheduleCommand = parseScheduleCommand(
    trimmedText,
    deps.scheduleTimezone ?? defaultTimeZone(),
  )
  if (scheduleCommand) {
    if (
      message.chatType === 'group' &&
      /^\/schedule\b/i.test(trimmedText) &&
      /(?:^|\s)(?:--)?project=/i.test(trimmedText.split('::')[0] ?? '')
    ) {
      await sendText(chatId, PROJECT_PRIVATE_REPLY)
      return
    }
    if (
      message.chatType === 'group' &&
      ((scheduleCommand.kind === 'create' &&
        (scheduleCommand.request.backend === 'codex' ||
          Boolean(scheduleCommand.request.projectPath))) ||
        (scheduleCommand.kind === 'error' &&
          /^\/schedule\b/i.test(trimmedText) &&
          /(?:^|\s)(?:--)?(?:backend=codex|project=)/i.test(trimmedText.split('::')[0] ?? '')))
    ) {
      await sendText(chatId, PROJECT_PRIVATE_REPLY)
      return
    }
    if (scheduleCommand.kind === 'error') {
      await sendText(chatId, scheduleCommand.message)
      return
    }
    if (!deps.schedules) {
      await sendText(chatId, '定时任务未启用。')
      return
    }
    try {
      if (scheduleCommand.kind === 'create') {
        const operations = deps.operations as BusinessOperations
        const request = scheduleCommand.request
        const outcome = await operations.createSchedule({
          actor: { scope, sourceMessageId: message.messageId },
          kind: request.timing.kind,
          ...(request.timing.kind === 'once'
            ? { localDate: request.timing.localDate }
            : {}),
          localTime: request.timing.localTime,
          backend: request.backend,
          ...(request.projectPath ? { projectInput: request.projectPath } : {}),
          instruction: request.instruction,
          timezone: request.timezone,
          catchUp: request.catchUp,
        })
        if (!outcome.ok) {
          await sendText(chatId, outcome.error)
          return
        }
        await sendText(
          chatId,
          `定时计划已创建：\n${formatScheduleSummary(outcome.record)}`,
        )
        return
      }
      if (scheduleCommand.kind === 'list') {
        const records = await deps.schedules.list(chatId, message.threadId)
        const visible =
          message.chatType === 'group'
            ? records.filter((record) => record.backend === 'dsh' && !record.projectPath)
            : records
        if (visible.length === 0) {
          await sendText(
            chatId,
            message.chatType === 'group' && records.length > 0
              ? '当前没有可用的群聊提醒。项目操作请在私聊中使用。'
              : '当前没有定时计划。',
          )
        } else {
          const shown = visible.slice(0, 10).map(formatScheduleSummary)
          if (visible.length > shown.length) {
            shown.push(`…还有 ${visible.length - shown.length} 个计划，请先删除不再需要的计划。`)
          }
          await sendText(chatId, shown.join('\n\n'))
        }
        return
      }
      if (!scheduleCommand.id) {
        await sendText(chatId, '用法：/unschedule <任务 ID>')
        return
      }
      const removed = await deps.schedules.remove(
        scheduleCommand.id,
        chatId,
        message.threadId,
      )
      await sendText(
        chatId,
        removed ? `已删除定时计划 ${scheduleCommand.id}。` : '没有找到这个计划。',
      )
    } catch (error) {
      deps.logger?.error(`定时任务操作失败：${safeErrorLabel(error)}`)
      await sendText(chatId, scheduleFailureReply(error))
    }
    return
  }

  if (trimmedText === NEW_CHAT_COMMAND) {
    if (deps.conversationContext) {
      try {
        await deps.conversationContext.clear(sessionKey)
      } catch (error) {
        deps.logger?.error(`清除会话引用失败：${safeErrorLabel(error)}`)
        await sendText(chatId, REFERENCE_CLEAR_FAILURE_REPLY)
        return
      }
    }
    try {
      await deps.sessions.clear(sessionKey)
    } catch (error) {
      deps.logger?.error(`清除会话记录失败：${safeErrorLabel(error)}`)
      await sendText(chatId, sessionClearFailureReply(error))
      return
    }
    pendingAttachments.delete(sessionKey)
    await sendText(chatId, NEW_CHAT_REPLY)
    return
  }

  if (
    message.chatType === 'group' &&
    (trimmedText === '/memory' || parseMemoryCommand(trimmedText))
  ) {
    await sendText(chatId, GROUP_MEMORY_PRIVATE_REPLY)
    return
  }

  if (trimmedText === '/memory') {
    if (!deps.memory) {
      await sendText(chatId, '长期记忆未启用。')
      return
    }
    try {
      await sendText(chatId, formatMemoryReply(await deps.memory.loadContext()))
    } catch (error) {
      deps.logger?.error(`读取长期记忆失败：${safeErrorLabel(error)}`)
      await sendText(chatId, '读取长期记忆失败，请稍后重试。')
    }
    return
  }

  const memoryCommand = parseMemoryCommand(trimmedText)
  if (memoryCommand) {
    if (!deps.memory) {
      await sendText(chatId, '长期记忆未启用。')
      return
    }
    if (!memoryCommand.content) {
      await sendText(chatId, MEMORY_COMMAND_USAGE[memoryCommand.kind])
      return
    }
    try {
      if (memoryCommand.kind === 'remember') {
        const outcome = await deps.memory.remember(memoryCommand.content)
        await sendText(chatId, outcome === 'existing' ? '这条已经记住了。' : '已记住。')
      } else {
        const removed = await deps.memory.forget(memoryCommand.content)
        await sendText(chatId, removed ? '已忘记这条记忆。' : '没有找到这条记忆。')
      }
    } catch (error) {
      deps.logger?.error(`更新长期记忆失败：${safeErrorLabel(error)}`)
      await sendText(chatId, '更新长期记忆失败，请稍后重试。')
    }
    return
  }

  if (deps.ticketRouter) {
    try {
      const routed = await deps.ticketRouter.route({
        scope,
        text: withAttachmentContext(message.text, message.attachments),
        ...(message.messageId ? { messageId: message.messageId } : {}),
        ...(message.senderId ? { senderId: message.senderId } : {}),
      })
      if (routed.handled) {
        if (routed.reply) await sendText(chatId, routed.reply)
        return
      }
    } catch (error) {
      deps.logger?.warn(`任务后续消息路由失败：${safeErrorLabel(error)}`)
      // Fall back to the ordinary Coordinator path; follow-up routing failure
      // must not drop a user message.
    }
  }

  await runDshTurn(
    scope,
    withAttachmentContext(message.text, message.attachments),
    deps,
    sendText,
    { allowTools: scope.chatType !== 'group', userText: message.text },
  )
}

export type DshTurnOutcome =
  | { status: 'completed'; result: string }
  | { status: 'failed'; error: string }

export interface DshTurnRunOptions {
  allowTools?: boolean
  extraContext?: string
  userText?: string
  toolPolicy?: ToolTurnPolicy
}

export async function runDshTurn(
  scope: ConversationScope,
  text: string,
  deps: DshRuntimeDeps,
  sendText?: SendText,
  options: DshTurnRunOptions = {},
): Promise<DshTurnOutcome> {
  const chatId = scope.chatId
  const sessionKey = conversationKey(scope)
  const deliver = async (reply: string): Promise<void> => {
    if (sendText) await sendText(chatId, reply)
  }

  let existingSessionId: string | undefined
  try {
    existingSessionId = await deps.sessions.get(sessionKey)
  } catch (error) {
    deps.logger?.error(`读取会话记录失败：${safeErrorLabel(error)}`)
    const reply = sessionReadFailureReply(error)
    await deliver(reply)
    return { status: 'failed', error: reply }
  }

  const allowTools = scope.chatType === 'p2p' && options.allowTools !== false
  let extraContext = options.extraContext?.trim() ?? ''
  if (allowTools && deps.toolRuntime) {
    try {
      const toolContext = await deps.toolRuntime.buildPromptContext(scope)
      if (toolContext.trim()) {
        extraContext = [extraContext, toolContext.trim()].filter(Boolean).join('\n\n')
      }
    } catch (error) {
      deps.logger?.warn(`构建工具上下文失败：${safeErrorLabel(error)}`)
    }
  }

  if (deps.conversationContext) {
    try {
      const userText = options.userText ?? text
      const references =
        typeof deps.conversationContext.pruneExpiredTransient === 'function'
          ? await deps.conversationContext.pruneExpiredTransient(sessionKey, Date.now())
          : await deps.conversationContext.get(sessionKey)
      const cancellation = isCancellationText(userText)
      const selection = selectCandidateFromText(userText, references.candidates)
      if (
        cancellation ||
        (references.pendingAction !== undefined && selection.status === 'none')
      ) {
        await deps.conversationContext.clearTransientSelection(sessionKey)
      }
    } catch {
      // Candidate cleanup is best-effort; it must not block ordinary chat.
    }
  }

  let prompt = text
  if (deps.memory) {
    try {
      if (scope.chatType === 'group') {
        const soul = await deps.memory.loadSoul()
        prompt = buildDshPrompt(
          text,
          {
            soul: soul.soul,
            memory: '',
            soulTruncated: soul.soulTruncated,
            memoryTruncated: false,
          },
          {
            includeMemory: false,
            ...(extraContext ? { extraContext } : {}),
          },
        )
      } else {
        prompt = buildDshPrompt(
          text,
          await deps.memory.loadContext(),
          extraContext ? { extraContext } : {},
        )
      }
    } catch (error) {
      deps.logger?.error(`读取长期记忆失败：${safeErrorLabel(error)}`)
      const reply = '读取长期记忆失败，请稍后重试。'
      await deliver(reply)
      return { status: 'failed', error: reply }
    }
  }
  if (!deps.memory && extraContext) prompt = `${extraContext}\n\n${text}`

  let ask = allowTools ? deps.ask : (deps.plainAsk ?? deps.ask)
  const callOptions: DshAskCallOptions = {}
  if (scope.chatType === 'group' && deps.groupWorkingDirectory) {
    callOptions.workingDirectory = deps.groupWorkingDirectory
  }
  let toolTurn: { env: NodeJS.ProcessEnv; close(): void } | undefined
  if (allowTools && deps.toolRuntime) {
    try {
      toolTurn = deps.toolRuntime.beginTurn(
        scope,
        options.userText ?? text,
        options.toolPolicy,
      )
      callOptions.env = toolTurn.env
    } catch (error) {
      deps.logger?.warn(`启用工具桥失败：${safeErrorLabel(error)}`)
      ask = deps.plainAsk ?? deps.ask
    }
  }

  let result
  try {
    result = await ask(
      prompt,
      existingSessionId,
      Object.keys(callOptions).length > 0 ? callOptions : undefined,
    )
  } catch (error) {
    deps.logger?.warn(`DSH 调用失败：${safeErrorLabel(error)}`)
    const reply = dshFailureReply(error)
    await deliver(reply)
    return { status: 'failed', error: reply }
  } finally {
    toolTurn?.close()
  }

  const resetDuringTurn = deps.operations?.consumeSessionReset(scope) ?? false
  try {
    if (!resetDuringTurn) {
      await deps.sessions.set(sessionKey, result.sessionId)
    }
  } catch (error) {
    deps.logger?.error(`保存会话记录失败：${safeErrorLabel(error)}`)
    const reply = sessionSaveFailureReply()
    await deliver(reply)
    return { status: 'failed', error: reply }
  }

  await deliver(result.text)
  return { status: 'completed', result: result.text }
}

export function createDshHandler(
  deps: DshRuntimeDeps,
): (message: Incoming, sendText: SendText) => Promise<void> {
  const queue = deps.conversationQueue ?? new ConversationQueue()
  const pendingAttachments = new Map<string, { items: StoredAttachment[]; at: number }>()
  const operations =
    deps.operations ??
    new BusinessOperations({
      workers: deps.workers,
      schedules: deps.schedules,
      projects: deps.projects,
      skills: deps.skills,
      context: deps.conversationContext,
      sessions: deps.sessions,
      ledger: deps.actionLedger,
      actionGuard: deps.actionGuard,
      ...(deps.logger ? { logger: deps.logger } : {}),
    })
  const ticketRouter =
    deps.ticketRouter ??
    (deps.workers && deps.conversationContext
      ? new TicketSubscriptionRouter({
          workers: deps.workers,
          context: deps.conversationContext,
        })
      : undefined)
  const runtimeDeps: DshRuntimeDeps = deps.operations
    ? { ...deps, ...(ticketRouter ? { ticketRouter } : {}) }
    : {
        ...deps,
        operations,
        ...(ticketRouter ? { ticketRouter } : {}),
      }
  return (message, sendText) =>
    queue.enqueue(conversationKey(scopeFromIncoming(message)), () =>
      handleDshMessage(message, sendText, runtimeDeps, pendingAttachments),
    )
}
