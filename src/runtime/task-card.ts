import type { ChannelLogger, SendText } from '../channels/feishu.js'
import type { WorkerManager, WorkerTask } from '../workers/types.js'
import {
  formatTaskResult,
  formatWorkerStatus,
} from './worker-format.js'

export type TaskCard = Record<string, unknown>

export interface TaskReplyTarget {
  chatId: string
  chatType?: 'group'
  threadId?: string
  sourceMessageId?: string
}

export interface TaskTransport {
  sendText: SendText
  sendTargetText?: (target: TaskReplyTarget, text: string) => Promise<void>
  sendCard?: (chatId: string, card: TaskCard) => Promise<string>
  updateCard?: (messageId: string, card: TaskCard) => Promise<void>
  sendTaskText?: (task: WorkerTask, text: string) => Promise<void>
  sendTaskCard?: (task: WorkerTask, card: TaskCard) => Promise<string>
}

export interface CardActionResponse {
  toast?: {
    type: 'info' | 'success' | 'error' | 'warning'
    content: string
  }
  card?: {
    type: 'raw'
    data: TaskCard
  }
}

export interface TaskCardAction {
  op: 'stop' | 'result'
  taskId: string
  chatId: string
  threadId?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function truncate(text: string, limit: number): string {
  const characters = Array.from(text)
  if (characters.length <= limit) return characters.join('')
  return `${characters.slice(0, limit).join('')}…`
}

function cardHeaderTemplate(task: WorkerTask): string {
  switch (task.status) {
    case 'queued':
    case 'waiting':
    case 'blocked':
      return 'orange'
    case 'completed':
      return 'green'
    case 'failed':
      return 'red'
    case 'stopped':
      return 'grey'
    case 'needs-review':
      return 'orange'
    case 'starting':
    case 'running':
      return 'blue'
  }
}

export function buildTaskCard(task: WorkerTask): TaskCard {
  if (task.chatType === 'group') {
    return {
      config: { wide_screen_mode: true, update_multi: true },
      header: {
        template: cardHeaderTemplate(task),
        title: { tag: 'plain_text', content: 'MyLuLu Worker' },
      },
      elements: [
        {
          tag: 'markdown',
          content: `**任务 ID**：${task.id}\n**状态**：${formatWorkerStatus(task.status)}\n项目操作请在私聊中使用。`,
        },
      ],
    }
  }
  const summaryLines = [
    `**任务 ID**：${task.id}`,
    `**后端**：${task.backend}`,
    `**状态**：${formatWorkerStatus(task.status)}`,
    `**项目**：${task.projectPath}`,
    `**工作区**：${task.worktreePath}`,
  ]
  if (task.workerSessionId) summaryLines.push(`**Worker 会话**：${task.workerSessionId}`)
  if (task.threadId) summaryLines.push(`**线程**：${task.threadId}`)
  if (task.error) summaryLines.push(`**原因**：${truncate(task.error, 500)}`)

  const elements: Array<Record<string, unknown>> = [
    { tag: 'markdown', content: summaryLines.join('\n') },
  ]
  if (task.status === 'completed' && task.result) {
    elements.push({
      tag: 'markdown',
      content: `**结果摘要**\n${truncate(task.result, 800)}`,
    })
  }
  const actions: Array<Record<string, unknown>> = [
    {
      tag: 'button',
      type: 'default',
      text: { tag: 'plain_text', content: '查看结果' },
      value: {
        op: 'result',
        taskId: task.id,
        chatId: task.chatId,
        ...(task.threadId ? { threadId: task.threadId } : {}),
      },
    },
  ]
  if (
    task.status === 'queued' ||
    task.status === 'starting' ||
    task.status === 'running' ||
    task.status === 'waiting' ||
    task.status === 'blocked'
  ) {
    actions.push({
      tag: 'button',
      type: 'danger',
      text: { tag: 'plain_text', content: '停止任务' },
      value: {
        op: 'stop',
        taskId: task.id,
        chatId: task.chatId,
        ...(task.threadId ? { threadId: task.threadId } : {}),
      },
    })
  }
  elements.push({ tag: 'action', actions })

  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: cardHeaderTemplate(task),
      title: { tag: 'plain_text', content: `MyLuLu Worker · ${task.id}` },
    },
    elements,
  }
}

export function parseTaskCardAction(data: unknown): TaskCardAction | undefined {
  if (!isRecord(data) || !isRecord(data.action)) return undefined
  const value = data.action.value
  if (!isRecord(value)) return undefined
  const op = value.op
  const taskId = value.taskId
  const chatId = value.chatId
  if ((op !== 'stop' && op !== 'result') || !nonEmpty(taskId) || !nonEmpty(chatId)) {
    return undefined
  }
  const context = isRecord(data.context) ? data.context : undefined
  const contextChat = nonEmpty(context?.open_chat_id)
    ? context.open_chat_id
    : nonEmpty(data.open_chat_id)
      ? data.open_chat_id
      : undefined
  if (!contextChat || contextChat !== chatId) return undefined
  const threadId = nonEmpty(value.threadId) ? value.threadId : undefined
  return { op, taskId, chatId, ...(threadId ? { threadId } : {}) }
}

export class TaskCardActions {
  constructor(
    private readonly workers: WorkerManager,
    private readonly transport: TaskTransport,
    private readonly logger?: ChannelLogger,
  ) {}

  async handle(data: unknown): Promise<CardActionResponse> {
    const action = parseTaskCardAction(data)
    if (!action) {
      return { toast: { type: 'error', content: '无法识别或已失效的任务操作。' } }
    }
    try {
      const task = await this.workers.get(
        action.taskId,
        action.chatId,
        action.threadId,
      )
      if (!task) {
        return { toast: { type: 'error', content: '没有找到这个任务。' } }
      }
      if (task.chatType === 'group') {
        return { toast: { type: 'error', content: '项目操作请在私聊中使用' } }
      }
      if (action.op === 'result') {
        const resultText = formatTaskResult(task)
        if (this.transport.sendTaskText) {
          await this.transport.sendTaskText(task, resultText)
        } else {
          await this.transport.sendText(task.chatId, resultText)
        }
        return { toast: { type: 'info', content: '当前结果已发送到本聊天。' } }
      }
      const stopped = await this.workers.stop(
        task.id,
        task.chatId,
        action.threadId,
      )
      if (!stopped) {
        return { toast: { type: 'error', content: '没有找到这个任务。' } }
      }
      const message =
        stopped.status === 'stopped'
          ? `已请求停止任务 ${stopped.id}。`
          : `任务已结束（${formatWorkerStatus(stopped.status)}），无需停止。`
      return {
        toast: {
          type: stopped.status === 'stopped' ? 'success' : 'info',
          content: message,
        },
        card: { type: 'raw', data: buildTaskCard(stopped) },
      }
    } catch (error) {
      this.logger?.warn(
        `任务卡片操作失败：${error instanceof Error ? error.name || 'Error' : typeof error}`,
      )
      return { toast: { type: 'error', content: '任务操作失败，请稍后重试。' } }
    }
  }
}
