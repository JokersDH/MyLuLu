import type {
  WorkerTask,
  WorkerTaskStatus,
} from '../workers/store.js'

const WORKER_STATUS_LABELS: Record<WorkerTaskStatus, string> = {
  queued: '排队中',
  starting: '启动中',
  running: '运行中',
  waiting: '等待中',
  blocked: '已阻塞',
  completed: '已完成',
  failed: '失败',
  stopped: '已停止',
  'needs-review': '需要人工检查',
}

const MAX_STATUS_INSTRUCTION_CHARS = 1_000
const MAX_NOTIFICATION_RESULT_CHARS = 1_500

function isComputerTask(task: WorkerTask): boolean {
  return (
    task.backend === 'computer' ||
    task.backend === 'computer-dsh' ||
    task.accessMode === 'computer'
  )
}

function workLocation(task: WorkerTask): string {
  return task.workDirectory || task.worktreePath
}

export function formatWorkerStatus(status: WorkerTaskStatus): string {
  return `${WORKER_STATUS_LABELS[status]}（${status}）`
}

function truncateCharacters(text: string, limit: number): string {
  const characters = Array.from(text)
  if (characters.length <= limit) return characters.join('')
  return `${characters.slice(0, limit).join('')}…`
}

export function formatTaskStarted(task: WorkerTask): string {
  if (isComputerTask(task)) {
    const lines = [
      `任务已启动：${task.id}（${task.backend}）`,
      `工作目录：${workLocation(task)}`,
      task.backend === 'computer-dsh'
        ? 'Computer DSH 模式由独立 DSH Session 自主完成多步任务，直接操作指定目录，不创建 Git worktree。'
        : 'Computer 模式直接操作指定目录，不创建 Git worktree；已有文件和修改会保留在原目录。',
      `可使用 /status ${task.id} 或 /result ${task.id} 查看进度。`,
    ]
    return lines.join('\n')
  }
  const lines = [
    `任务已启动：${task.id}（${task.backend}）`,
    `项目：${task.projectPath}`,
    `工作区：${task.worktreePath}`,
  ]
  if (task.baseCommit) lines.push(`基准提交：${task.baseCommit}`)
  lines.push('工作区从已提交的 HEAD 创建，看不到主工作区未提交的改动。')
  lines.push(`可使用 /status ${task.id} 或 /result ${task.id} 查看进度。`)
  return lines.join('\n')
}

export function formatTaskList(shown: WorkerTask[], total: number): string {
  if (shown.length === 0) return '当前没有任务。'
  const lines = shown.map(
    (task, index) =>
      `${index + 1}. ${task.id}：${formatWorkerStatus(task.status)} · ${task.backend} · ${task.projectPath}`,
  )
  if (total > shown.length) {
    lines.push(`…还有 ${total - shown.length} 个较早的任务，请用 /status <任务 ID> 查看。`)
  }
  return `当前任务：\n${lines.join('\n')}`
}

export function formatTaskStatus(task: WorkerTask): string {
  const lines = [
    `任务 ${task.id}`,
    `状态：${formatWorkerStatus(task.status)}`,
    `后端：${task.backend}`,
    `项目：${task.projectPath}`,
    isComputerTask(task)
      ? `工作目录：${workLocation(task)}`
      : `工作区：${task.worktreePath}`,
    ...(isComputerTask(task)
      ? [
          `访问模式：computer`,
          ...(task.backend === 'computer-dsh' || task.computerMode === 'dsh'
            ? ['Computer 模式：computer-dsh']
            : []),
        ]
      : []),
    `创建时间：${task.createdAt}`,
  ]
  if (task.baseCommit) lines.push(`基准提交：${task.baseCommit}`)
  if (task.threadId) lines.push(`线程：${task.threadId}`)
  if (task.startedAt) lines.push(`开始时间：${task.startedAt}`)
  if (task.finishedAt) lines.push(`完成时间：${task.finishedAt}`)
  if (task.workerSessionId) lines.push(`Worker 会话：${task.workerSessionId}`)
  if (task.error) lines.push(`原因：${task.error}`)
  const instruction = truncateCharacters(task.instruction, MAX_STATUS_INSTRUCTION_CHARS)
  lines.push('', '任务描述：', instruction)
  return lines.join('\n')
}

export function formatTaskResult(task: WorkerTask | undefined): string {
  if (!task) return '没有找到这个任务。'
  switch (task.status) {
    case 'completed':
      if (isComputerTask(task)) {
        return [
          `任务 ${task.id} 已完成。`,
          `后端：${task.backend}`,
          `工作目录：${workLocation(task)}`,
          'Computer 模式直接操作指定目录，不创建 Git worktree。',
          '',
          '结果：',
          task.result ?? 'Computer 已完成，但没有返回结果摘要。',
        ].join('\n')
      }
      return [
        `任务 ${task.id} 已完成。`,
        `后端：${task.backend}`,
        `工作区：${task.worktreePath}`,
        '改动保留在独立工作区，尚未合并到原项目。',
        '',
        '结果：',
        task.result ?? 'Worker 已完成，但没有返回结果摘要。',
      ].join('\n')
    case 'failed':
      return [
        `任务 ${task.id} 失败。`,
        `后端：${task.backend}`,
        isComputerTask(task) ? `工作目录：${workLocation(task)}` : `工作区：${task.worktreePath}`,
        `原因：${task.error ?? 'Worker 任务执行失败。'}`,
      ].join('\n')
    case 'stopped':
      return [
        `任务 ${task.id} 已停止。`,
        `后端：${task.backend}`,
        isComputerTask(task) ? `工作目录：${workLocation(task)}` : `工作区：${task.worktreePath}`,
      ].join('\n')
    case 'needs-review':
      return [
        `任务 ${task.id} 需要人工检查（needs-review）。`,
        `后端：${task.backend}`,
        isComputerTask(task) ? `工作目录：${workLocation(task)}` : `工作区：${task.worktreePath}`,
        `原因：${task.error ?? 'MyLuLu 重启时该任务尚未完成，请检查工作区。'}`,
      ].join('\n')
    case 'starting':
    case 'running':
    case 'queued':
    case 'waiting':
    case 'blocked':
      return `任务 ${task.id} 仍在运行（${formatWorkerStatus(task.status)}）。请稍后用 /status ${task.id} 查询。`
  }
}

export function formatTaskProgress(task: WorkerTask): string {
  return [
    `任务 ${task.id}（${task.backend}）仍在运行（${formatWorkerStatus(task.status)}）。`,
    '这是本轮唯一的等待提示，完成后会再通知一次。',
    `也可以稍后用 /status ${task.id} 或 /result ${task.id} 查询。`,
  ].join('\n')
}

export function formatTaskNotification(task: WorkerTask): string {
  if (
    task.status === 'starting' ||
    task.status === 'running' ||
    task.status === 'queued' ||
    task.status === 'waiting' ||
    task.status === 'blocked'
  ) {
    return formatTaskProgress(task)
  }
  if (task.status === 'completed') {
    const result = truncateCharacters(
      task.result ?? 'Worker 已完成，但没有返回结果摘要。',
      MAX_NOTIFICATION_RESULT_CHARS,
    )
    return [
      `任务 ${task.id}（${task.backend}）已完成。`,
      isComputerTask(task) ? `工作目录：${workLocation(task)}` : `工作区：${task.worktreePath}`,
      isComputerTask(task)
        ? 'Computer 模式直接操作指定目录，不创建 Git worktree。'
        : '改动保留在独立工作区，尚未合并到原项目。',
      '',
      '结果摘要：',
      result,
      '',
      `完整结果请发送 /result ${task.id} 查看。`,
    ].join('\n')
  }
  if (task.status === 'failed') {
    return [
      `任务 ${task.id}（${task.backend}）失败。`,
      isComputerTask(task) ? `工作目录：${workLocation(task)}` : `工作区：${task.worktreePath}`,
      `原因：${task.error ?? 'Worker 任务执行失败。'}`,
      `详情请发送 /result ${task.id} 查看。`,
    ].join('\n')
  }
  if (task.status === 'stopped') {
    return [
      `任务 ${task.id}（${task.backend}）已停止。`,
      isComputerTask(task) ? `工作目录：${workLocation(task)}` : `工作区：${task.worktreePath}`,
      isComputerTask(task) ? '指定目录中已有的改动会保留。' : '已有改动保留在该工作区。',
    ].join('\n')
  }
  return [
    `任务 ${task.id}（${task.backend}）需要人工检查（needs-review）。`,
    isComputerTask(task) ? `工作目录：${workLocation(task)}` : `工作区：${task.worktreePath}`,
    `原因：${task.error ?? 'MyLuLu 重启时该任务尚未完成，请检查工作区。'}`,
    `详情请发送 /status ${task.id} 或 /result ${task.id} 查看。`,
  ].join('\n')
}
