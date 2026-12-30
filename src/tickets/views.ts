import type {
  Assignment,
  Mandate,
  Ticket,
  TicketAccessMode,
  TicketStatus,
  TicketSubscription,
  WorkerReport,
} from './types.js'
import type { WorkerTask } from '../workers/types.js'

/**
 * Derive the canonical Ticket view from a legacy/compatibility task record.
 * Historical tasks without the new fields are filled with safe defaults.
 */
export function toTicket(task: WorkerTask): Ticket {
  const accessMode: TicketAccessMode =
    task.accessMode === 'computer' ||
    task.backend === 'computer' ||
    task.backend === 'computer-dsh'
      ? 'computer'
      : 'workspace'
  const workDirectory = task.workDirectory || task.worktreePath || task.projectPath
  const assignments: Assignment[] = task.assignments?.length
    ? task.assignments.map((item) => ({ ...item }))
    : task.assignmentId
      ? [
          {
            id: task.assignmentId,
            ticketId: task.id,
            executor: task.backend,
            status: 'ended',
            backend: task.backend,
            accessMode,
            workDirectory,
            ...(task.startedAt ? { startedAt: task.startedAt } : {}),
            ...(task.finishedAt ? { endedAt: task.finishedAt } : {}),
            ...(task.error ? { error: task.error } : {}),
          },
        ]
      : []
  const reports: WorkerReport[] = task.reports?.length
    ? task.reports.map((item) => ({
        ...item,
        ...(item.changedPaths ? { changedPaths: [...item.changedPaths] } : {}),
        ...(item.commands
          ? { commands: item.commands.map((command) => ({ ...command })) }
          : {}),
      }))
    : task.lastReport
      ? [{ ...task.lastReport }]
      : []
  const mandate: Mandate = task.mandate
    ? {
        ...task.mandate,
        ...(task.mandate.userConstraints
          ? { userConstraints: [...task.mandate.userConstraints] }
          : {}),
      }
    : {
        requestedBy: task.chatId,
        ...(task.sourceMessageId ? { sourceMessageId: task.sourceMessageId } : {}),
        scope: `${accessMode}:${workDirectory}`,
      }
  const subscription: TicketSubscription | undefined = task.subscription
    ? { ...task.subscription }
    : {
        active:
          task.status === 'queued' ||
          task.status === 'running' ||
          task.status === 'waiting' ||
          task.status === 'blocked' ||
          task.status === 'starting',
        source: task.source ?? 'feishu',
        chatId: task.chatId,
        ...(task.chatType ? { chatType: task.chatType } : {}),
        ...(task.threadId ? { threadId: task.threadId } : {}),
        ...(task.sourceMessageId ? { sourceMessageId: task.sourceMessageId } : {}),
        createdAt: task.createdAt,
      }
  return {
    id: task.id,
    source: task.source ?? 'feishu',
    chatId: task.chatId,
    ...(task.threadId ? { threadId: task.threadId } : {}),
    ...(task.sourceMessageId ? { sourceMessageId: task.sourceMessageId } : {}),
    instruction: task.instruction,
    ...(task.projectPath ? { projectPath: task.projectPath } : {}),
    workDirectory,
    accessMode,
    backend: task.backend,
    ...(accessMode === 'computer'
      ? {
          computerMode:
            task.computerMode ??
            (task.backend === 'computer-dsh' ? 'dsh' : 'ops'),
        }
      : {}),
    status: task.status as TicketStatus,
    ...(task.assignmentId ? { assignmentId: task.assignmentId } : {}),
    mandate,
    ...(task.lastReport ? { lastReport: { ...task.lastReport } } : {}),
    assignments,
    reports,
    subscription,
    ...(task.followUps
      ? { followUps: task.followUps.map((item) => ({ ...item })) }
      : {}),
    createdAt: task.createdAt,
    updatedAt: task.updatedAt ?? task.finishedAt ?? task.startedAt ?? task.createdAt,
    ...(task.stopReason ? { stopReason: task.stopReason } : {}),
  }
}

export function reportStateForStatus(status: TicketStatus): WorkerReport['state'] {
  switch (status) {
    case 'completed':
      return 'ready'
    case 'failed':
      return 'failed'
    case 'stopped':
      return 'dropped'
    case 'waiting':
      return 'waiting'
    case 'blocked':
    case 'needs-review':
      return 'blocked'
    case 'queued':
    case 'running':
      return 'progress'
  }
}
