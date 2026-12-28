import type { TaskNotifier, WorkerTask } from '../workers/types.js'
import { buildTaskCard, type TaskTransport } from './task-card.js'
import {
  formatTaskNotification,
  formatTaskProgress,
  formatTaskStarted,
} from './worker-format.js'

export class FeishuTaskNotifier implements TaskNotifier {
  constructor(private readonly transport: TaskTransport) {}

  async notifyStarted(task: WorkerTask): Promise<string | undefined> {
    if (task.chatType === 'group') return undefined
    if (this.transport.sendTaskCard || this.transport.sendCard) {
      try {
        const card = buildTaskCard(task)
        return this.transport.sendTaskCard
          ? await this.transport.sendTaskCard(task, card)
          : await this.transport.sendCard!(task.chatId, card)
      } catch {
        // Fall back to the text start message when card delivery fails.
      }
    }
    await this.sendTextForTask(task, formatTaskStarted(task))
    return undefined
  }

  async notifyProgress(task: WorkerTask): Promise<void> {
    if (task.chatType === 'group') return
    await this.updateCardOrFallback(task, formatTaskProgress(task))
  }

  async notifyFinal(task: WorkerTask): Promise<void> {
    if (task.chatType === 'group') return
    await this.updateCardOrFallback(task, formatTaskNotification(task))
  }

  private async updateCardOrFallback(task: WorkerTask, fallbackText: string): Promise<void> {
    if (task.cardMessageId && this.transport.updateCard) {
      try {
        await this.transport.updateCard(task.cardMessageId, buildTaskCard(task))
        return
      } catch {
        // Keep the task result and fall back to a plain text notification.
      }
    }
    await this.sendTextForTask(task, fallbackText)
  }

  private async sendTextForTask(task: WorkerTask, text: string): Promise<void> {
    if (this.transport.sendTaskText) {
      await this.transport.sendTaskText(task, text)
    } else {
      await this.transport.sendText(task.chatId, text)
    }
  }
}
