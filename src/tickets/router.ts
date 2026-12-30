import {
  candidateFromTask,
  isBareCandidateSelection,
  selectCandidateFromText,
  tasksForDisplay,
} from '../runtime/candidate-selection.js'
import type {
  ConversationContextStore,
  ConversationReferences,
} from '../runtime/conversation-context.js'
import { conversationKey, type ConversationScope } from '../runtime/scope.js'
import type {
  FollowUpOutcome,
  WorkerBackendName,
  WorkerManager,
  WorkerTask,
} from '../workers/types.js'

const ACTIVE_STATUSES = new Set([
  'queued',
  'starting',
  'running',
  'waiting',
  'blocked',
])

const CONTINUE_PATTERN =
  /(?:继续|接着)(?:一下|着)?(?:刚才|之前|那个|这个|上次)?的?(?:任务|检查|分析|工作|处理|执行|做)(?!项目)|(?:继续|接着)(?:刚才|之前|那个|这个|上次)(?:的)?(?:任务|检查|分析|工作)|(?:继续|接着)处理(?:刚才|之前|那个|这个|上次)(?:的)?(?:任务|检查|分析|工作)/

const SUPPLEMENT_PATTERN =
  /(?:补充|追加|再加|再补充)(?:一下|一点|一些)?(?:要求|需求|说明|条件|任务)?|给(?:刚才|之前|那个|这个)?任务(?:补充|追加|加)|向(?:刚才|之前|那个|这个)?任务(?:补充|追加|加)|再给(?:刚才|之前|那个|这个)?任务(?:补充|追加|加)/

export function isTicketFollowUpText(text: string): boolean {
  return CONTINUE_PATTERN.test(text) || SUPPLEMENT_PATTERN.test(text)
}

export function isExplicitContinueText(text: string): boolean {
  return CONTINUE_PATTERN.test(text)
}

export function backendSwitchFromText(text: string): WorkerBackendName | undefined {
  const match =
    /(?:换成|换用|改用|切换到|切到|转成)\s*(?:用)?\s*(codex|dsh|computer|电脑执行器|电脑)/i.exec(
      text,
    )
  if (!match?.[1]) return undefined
  const value = match[1].toLowerCase()
  if (value === 'codex') return 'codex'
  if (value === 'dsh') return 'dsh'
  return 'computer'
}

export interface TicketRouteInput {
  scope: ConversationScope
  text: string
  messageId?: string
  senderId?: string
}

export interface TicketRouteOutcome {
  handled: boolean
  reply?: string
  action?: 'followup' | 'continue' | 'clarify' | 'stopped' | 'none'
  ticketId?: string
  outcome?: FollowUpOutcome
}

export interface TicketRouterOptions {
  workers: WorkerManager
  context?: ConversationContextStore
  now?: () => Date
}

function shortLabel(task: WorkerTask): string {
  const compact = task.instruction.replace(/\s+/g, ' ').trim()
  const chars = Array.from(compact)
  return chars.length <= 50 ? chars.join('') : `${chars.slice(0, 50).join('')}…`
}

function mentionsTicketId(text: string, id: string): boolean {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?:^|[^A-Za-z0-9_-])${escaped}(?:$|[^A-Za-z0-9_-])`).test(text)
}

/**
 * Routes follow-up messages to the right Ticket. Ordinary chat and messages
 * that merely mention a Ticket as context are not handled here and fall back
 * to the Coordinator. A stopped Ticket is never revived by a normal message.
 */
export class TicketSubscriptionRouter {
  private readonly now: () => Date

  constructor(private readonly options: TicketRouterOptions) {
    this.now = options.now ?? (() => new Date())
  }

  async route(input: TicketRouteInput): Promise<TicketRouteOutcome> {
    const { scope } = input
    const text = input.text.trim()
    if (!text) return { handled: false }
    const key = conversationKey(scope)
    const references: ConversationReferences = this.options.context
      ? await this.options.context.get(key).catch(() => ({}))
      : {}
    const tasks = await this.options.workers
      .list(scope.chatId, scope.threadId)
      .catch(() => [] as WorkerTask[])
    if (tasks.length === 0) return { handled: false }

    const active = tasksForDisplay(tasks).filter((task) =>
      ACTIVE_STATUSES.has(task.status),
    )
    const switchBackend = backendSwitchFromText(text)
    const followUpIntent = isTicketFollowUpText(text) || switchBackend !== undefined
    const bareSelection =
      references.pendingAction?.action === 'ticket_followup' &&
      isBareCandidateSelection(text, references.candidates)
    // A message that merely mentions a Ticket ID as context is not a
    // follow-up instruction; let the Coordinator answer it read-only.
    if (!followUpIntent && !bareSelection) {
      return { handled: false }
    }

    let target: WorkerTask | undefined
    let selectionError: string | undefined
    if (bareSelection) {
      const selection = selectCandidateFromText(text, references.candidates)
      if (selection.status === 'selected') {
        target = tasks.find((task) => task.id === selection.candidate.id)
      } else if (selection.status === 'ambiguous') {
        selectionError = '你指代了多个候选，请明确告诉我要继续哪个任务。'
      }
    } else {
      const explicit = tasks.find((task) => mentionsTicketId(text, task.id))
      if (explicit) {
        target = explicit
      } else if (
        references.referencesCleared !== true &&
        references.lastTaskId
      ) {
        target = tasks.find((task) => task.id === references.lastTaskId)
      }
    }

    // If the user only mentioned a ticket as context without a continuation
    // instruction, leave the message to the Coordinator (read-only queries etc).
    if (!target && !followUpIntent) return { handled: false }

    if (!target) {
      if (references.referencesCleared === true) {
        if (active.length === 0) return { handled: false }
        return await this.clarify(input, active, references)
      }
      if (active.length === 1) {
        target = active[0]
      } else if (active.length > 1) {
        return await this.clarify(input, active, references)
      } else {
        // No active Ticket to continue. Hand back to the Coordinator so it can
        // create a new task only from explicit user authorization.
        return { handled: false }
      }
    }

    if (!target || (target.status !== undefined && !tasks.some((t) => t.id === target?.id))) {
      return { handled: false }
    }

    // A message in one Feishu Thread must never reach a Ticket subscribed to a
    // different Thread/chat. workers.list already scopes by chat+thread, but
    // re-check the Ticket subscription explicitly for defense in depth.
    const subscription = target.subscription
    if (subscription) {
      if (
        subscription.chatId !== scope.chatId ||
        (subscription.threadId ?? undefined) !== (scope.threadId ?? undefined)
      ) {
        return { handled: false }
      }
    }

    if (switchBackend) {
      if (ACTIVE_STATUSES.has(target.status)) {
        return {
          handled: true,
          action: 'clarify',
          ticketId: target.id,
          reply: `任务 ${target.id} 当前正在由 ${target.backend} 执行；不会静默替换运行中的后端。请先停止当前任务，或等它结束后再明确切换为 ${switchBackend}。`,
        }
      }
      if (target.status === 'stopped') {
        return {
          handled: true,
          action: 'stopped',
          ticketId: target.id,
          reply: `任务 ${target.id} 已停止，普通对话不会重新唤醒它；如需以 ${switchBackend} 重新执行，请明确说明新的任务要求。`,
        }
      }
      try {
        const switched = await this.options.workers.retryTicket?.(target.id, {
          chatId: scope.chatId,
          ...(scope.threadId ? { threadId: scope.threadId } : {}),
          ...(input.messageId ? { sourceMessageId: input.messageId } : {}),
          backend: switchBackend,
          instruction: text,
        })
        if (switched) {
          await this.options.context
            ?.update(key, { lastTaskId: switched.id })
            .catch(() => undefined)
          await this.options.context?.clearPendingAction(key).catch(() => undefined)
          return {
            handled: true,
            action: 'continue',
            ticketId: switched.id,
            reply: `已为任务 ${switched.id} 创建新的 ${switchBackend} Assignment，没有替换正在执行的后端。`,
          }
        }
      } catch (error) {
        return {
          handled: true,
          action: 'clarify',
          ticketId: target.id,
          reply:
            error instanceof Error
              ? error.message
              : `无法把任务 ${target.id} 切换为 ${switchBackend}。`,
        }
      }
    }

    if (ACTIVE_STATUSES.has(target.status)) {
      const outcome = await this.options.workers.followUp?.(target.id, {
        text,
        chatId: scope.chatId,
        ...(scope.threadId ? { threadId: scope.threadId } : {}),
        ...(input.messageId ? { messageId: input.messageId } : {}),
      })
      if (outcome?.ok) {
        await this.options.context
          ?.update(key, { lastTaskId: target.id })
          .catch(() => undefined)
        await this.options.context?.clearPendingAction(key).catch(() => undefined)
        return {
          handled: true,
          action: 'followup',
          ticketId: target.id,
          outcome,
          reply:
            outcome.delivered === 'executor'
              ? `已把补充要求交给任务 ${target.id}（${target.backend}）。`
              : `已把补充要求交给任务 ${target.id}（${target.backend}），将在当前步骤结束后继续处理。`,
        }
      }
      if (outcome?.ended) {
        // Fall through to ended-ticket handling below.
      } else if (outcome && !outcome.ok) {
        return {
          handled: true,
          action: 'clarify',
          reply: outcome.error ?? '无法把补充要求交给该任务。',
        }
      }
    }

    // Ended Tickets: ordinary follow-up messages go back to the Coordinator.
    // Only an explicit "continue the task" wording may retry a completed or
    // failed Ticket (never a stopped one).
    if (!isExplicitContinueText(text)) {
      return { handled: false }
    }
    if (target.status === 'stopped') {
      await this.options.context?.clearPendingAction(key).catch(() => undefined)
      return {
        handled: true,
        action: 'stopped',
        ticketId: target.id,
        reply: `任务 ${target.id} 已停止，普通对话不会重新唤醒它；如需重新执行，请明确说明新的任务要求。`,
      }
    }
    if (
      target.status === 'completed' ||
      target.status === 'failed' ||
      target.status === 'needs-review'
    ) {
      try {
        const retried = await this.options.workers.retryTicket?.(target.id, {
          chatId: scope.chatId,
          ...(scope.threadId ? { threadId: scope.threadId } : {}),
          ...(input.messageId ? { sourceMessageId: input.messageId } : {}),
          instruction: text,
        })
        if (retried) {
          await this.options.context
            ?.update(key, { lastTaskId: retried.id })
            .catch(() => undefined)
          await this.options.context?.clearPendingAction(key).catch(() => undefined)
          return {
            handled: true,
            action: 'continue',
            ticketId: retried.id,
            reply: `已继续任务 ${retried.id}，创建了新的执行 Assignment（${retried.backend}）。`,
          }
        }
      } catch (error) {
        return {
          handled: true,
          action: 'clarify',
          ticketId: target.id,
          reply:
            error instanceof Error
              ? error.message
              : '无法继续这个任务，请明确目标后重试。',
        }
      }
    }
    return { handled: false }
  }

  private async clarify(
    input: TicketRouteInput,
    active: WorkerTask[],
    _references: ConversationReferences,
  ): Promise<TicketRouteOutcome> {
    const ordered = tasksForDisplay(active)
    const candidates = ordered.map(candidateFromTask)
    const key = conversationKey(input.scope)
    await this.options.context
      ?.update(key, {
        candidates,
        pendingAction: {
          kind: 'task_select',
          action: 'ticket_followup',
          candidateIds: ordered.map((task) => task.id),
          createdAt: this.now().toISOString(),
        },
      })
      .catch(() => undefined)
    const lines = ordered.map(
      (task, index) =>
        `${index + 1}. ${task.id}（${task.backend} · ${task.status}）：${shortLabel(task)}`,
    )
    return {
      handled: true,
      action: 'clarify',
      reply: `要继续哪个任务？当前有多个任务，请明确选择后再说一次：\n${lines.join('\n')}`,
    }
  }
}
