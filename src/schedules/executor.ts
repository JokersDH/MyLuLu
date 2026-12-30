import type { DshRuntimeDeps } from '../runtime/bot.js'
import { PROJECT_PRIVATE_REPLY, runDshTurn } from '../runtime/bot.js'
import { ConversationQueue } from '../runtime/conversation-queue.js'
import { conversationKey, scopeFromSchedule } from '../runtime/scope.js'
import type {
  ScheduleExecutionResult,
  ScheduleExecutor,
  ScheduleRecord,
  ScheduleReplyTarget,
} from './types.js'

function scheduleReplyTarget(schedule: ScheduleRecord): ScheduleReplyTarget {
  return {
    ...(schedule.chatType === 'group' ? { chatType: 'group' as const } : {}),
    ...(schedule.threadId ? { threadId: schedule.threadId } : {}),
    ...(schedule.sourceMessageId ? { sourceMessageId: schedule.sourceMessageId } : {}),
  }
}

export function createScheduleExecutor(deps: DshRuntimeDeps): ScheduleExecutor {
  const queue = deps.conversationQueue ?? new ConversationQueue()
  return async (schedule, sendText): Promise<ScheduleExecutionResult> => {
    const target = scheduleReplyTarget(schedule)
    if (
      schedule.chatType === 'group' &&
      (schedule.backend === 'codex' || Boolean(schedule.projectPath))
    ) {
      return {
        status: 'failed',
        error: PROJECT_PRIVATE_REPLY,
        alreadySent: true,
      }
    }
    if (schedule.backend === 'dsh') {
      const scope = scopeFromSchedule(schedule)
      const context = {
        scheduleId: schedule.id,
        ...(schedule.lastTriggerKey ?? schedule.lastScheduledFor
          ? { trigger: schedule.lastTriggerKey ?? schedule.lastScheduledFor }
          : {}),
      }
      const deliver = (chatId: string, text: string) =>
        sendText(chatId, text, target, context)
      const outcome = await queue.enqueue(
        conversationKey(scope),
        () =>
          runDshTurn(scope, schedule.instruction, deps, deliver, {
            allowTools: false,
          }),
      )
      return outcome.status === 'completed'
        ? { status: 'completed', result: outcome.result, alreadySent: true }
        : { status: 'failed', error: outcome.error, alreadySent: true }
    }

    if (!deps.workers) {
      return { status: 'failed', error: 'Worker 未启用。', alreadySent: false }
    }
    if (!schedule.projectPath) {
      return { status: 'failed', error: '缺少 Worker 项目路径。', alreadySent: false }
    }

    const task = await deps.workers.start({
      chatId: schedule.chatId,
      projectPath: schedule.projectPath,
      instruction: schedule.instruction,
      backend: schedule.backend,
      ...target,
    })
    await sendText(
      schedule.chatId,
      `定时计划 ${schedule.id} 已触发 Worker 任务 ${task.id}（${task.backend}）。完成后会通知结果。`,
      target,
      {
        scheduleId: schedule.id,
        ...(schedule.lastTriggerKey ?? schedule.lastScheduledFor
          ? { trigger: schedule.lastTriggerKey ?? schedule.lastScheduledFor }
          : {}),
      },
    )

    const final = deps.workers.waitForCompletion
      ? await deps.workers.waitForCompletion(task.id, schedule.chatId, schedule.threadId)
      : await deps.workers.get(task.id, schedule.chatId, schedule.threadId)
    if (!final) {
      return { status: 'failed', error: 'Worker 任务状态丢失。', alreadySent: true }
    }
    if (final.status === 'completed') {
      return {
        status: 'completed',
        result: final.result ?? 'Worker 已完成，但没有返回结果摘要。',
        alreadySent: true,
      }
    }
    if (final.status === 'failed' || final.status === 'stopped' || final.status === 'needs-review') {
      return {
        status: 'failed',
        error: final.error ?? `Worker 任务状态：${final.status}。`,
        alreadySent: true,
      }
    }
    return {
      status: 'completed',
      result: `Worker 任务 ${task.id} 仍在运行（${final.status}）。`,
      alreadySent: true,
    }
  }
}
