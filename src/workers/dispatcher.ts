import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { access, mkdir, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { TaskStore } from './store.js'
import { sanitizedWorkerEnv } from './process.js'
import {
  WorkerError,
  WorkerRunError,
  cloneWorkerTask,
  limitWorkerResult,
  type ComputerExecutionMode,
  type ComputerOperation,
  type FollowUpOutcome,
  type FollowUpRequest,
  type WorkerBackend,
  type WorkerBackendName,
  type WorkerHandle,
  type WorkerManager,
  type WorkerRequest,
  type WorkerResult,
  type WorkerSpec,
  type WorkerTask,
  type WorkerTaskStatus,
  type TaskNotifier,
} from './types.js'
import { normalizeComputerOperations, operationsFromInstruction } from './computer.js'
import { resolveComputerWorkDirectory } from './computer.js'
import { chooseComputerMode, isComputerBackendName } from './computer-mode.js'
import {
  reportStateForStatus,
  toTicket,
} from '../tickets/views.js'
import type {
  Assignment,
  Mandate,
  Ticket,
  TicketAccessMode,
  TicketFollowUp,
  TicketSubscription,
  WorkerReport,
} from '../tickets/types.js'

const execFileAsync = promisify(execFile)
const DEFAULT_TIMEOUT_MS = 30 * 60_000
const ACTIVE_TASK_STATUSES = new Set<WorkerTaskStatus>([
  'queued',
  'starting',
  'running',
  'waiting',
  'blocked',
])

export interface WorkerDispatcherOptions {
  taskStore: TaskStore
  worktreeRoot: string
  backends: WorkerBackend[]
  timeoutMs?: number
  progressDelayMs?: number
  env?: NodeJS.ProcessEnv
  onComplete?: (task: WorkerTask) => Promise<void> | void
  notifier?: TaskNotifier
  computerWorkingRoot?: string
  computerAccessMode?: 'enabled' | 'disabled'
}

interface ActiveRun {
  handle?: WorkerHandle
  handleReady: Promise<void>
  resolveHandleReady: () => void
  stopRequested: boolean
  timedOut: boolean
  timeoutTimer?: NodeJS.Timeout
  progressTimer?: NodeJS.Timeout
  progressTask?: Promise<void>
  commands?: WorkerResult['commands']
  pendingReport?: Partial<WorkerReport>
  done: Promise<void>
  resolveDone: () => void
}

function createActiveRun(): ActiveRun {
  let resolveDone!: () => void
  let resolveHandleReady!: () => void
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve
  })
  const handleReady = new Promise<void>((resolve) => {
    resolveHandleReady = resolve
  })
  return {
    stopRequested: false,
    timedOut: false,
    handleReady,
    resolveHandleReady,
    done,
    resolveDone,
  }
}

function expandProjectPath(value: string): string {
  const home = process.env.HOME || os.homedir()
  if (value === '~') return home
  if (value.startsWith('~/')) return path.join(home, value.slice(2))
  return path.resolve(value)
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target)
    return true
  } catch {
    return false
  }
}

function taskMatches(
  task: WorkerTask,
  chatId?: string,
  threadId?: string,
): boolean {
  if (chatId !== undefined && task.chatId !== chatId) return false
  if (chatId !== undefined || threadId !== undefined) {
    return (task.threadId ?? undefined) === (threadId ?? undefined)
  }
  return true
}

function uniqueId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`
}

function cloneFollowUps(items: TicketFollowUp[] | undefined): TicketFollowUp[] {
  return (items ?? []).map((item) => ({ ...item }))
}

function accessModeOf(task: WorkerTask): TicketAccessMode {
  return task.accessMode === 'computer' || isComputerBackendName(task.backend)
    ? 'computer'
    : 'workspace'
}

function workDirectoryOf(task: WorkerTask): string {
  return task.workDirectory || task.worktreePath || task.projectPath
}

export class WorkerDispatcher implements WorkerManager {
  private readonly tasks = new Map<string, WorkerTask>()
  private readonly active = new Map<string, ActiveRun>()
  private readonly backends = new Map<WorkerBackendName, WorkerBackend>()
  private readonly worktreeRoot: string
  private readonly timeoutMs: number
  private readonly progressDelayMs: number
  private readonly baseEnv: NodeJS.ProcessEnv
  private readonly computerWorkingRoot: string
  private readonly computerAccessMode: 'enabled' | 'disabled'
  private shuttingDown = false
  private initializePromise: Promise<void> | undefined
  private notifier: TaskNotifier | undefined

  constructor(private readonly options: WorkerDispatcherOptions) {
    if (!options.worktreeRoot.trim()) {
      throw new TypeError('worktreeRoot must not be blank')
    }
    this.worktreeRoot = path.resolve(options.worktreeRoot)
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.progressDelayMs = options.progressDelayMs ?? 60_000
    this.baseEnv = options.env ?? process.env
    this.computerWorkingRoot = path.resolve(
      options.computerWorkingRoot ||
        this.baseEnv.HOME ||
        this.baseEnv.COMPUTER_WORKING_ROOT ||
        os.homedir(),
    )
    this.computerAccessMode = options.computerAccessMode ?? 'enabled'
    this.notifier = options.notifier
    if (!Number.isFinite(this.timeoutMs) || this.timeoutMs <= 0) {
      throw new RangeError('timeoutMs must be a positive finite number')
    }
    if (!Number.isFinite(this.progressDelayMs) || this.progressDelayMs < 0) {
      throw new RangeError('progressDelayMs must be a non-negative finite number')
    }
    for (const backend of options.backends) {
      if (this.backends.has(backend.name)) {
        throw new TypeError(`duplicate Worker backend: ${backend.name}`)
      }
      this.backends.set(backend.name, backend)
    }
    if (this.backends.size === 0) {
      throw new TypeError('at least one Worker backend is required')
    }
  }

  async initialize(): Promise<void> {
    if (!this.initializePromise) {
      this.initializePromise = (async () => {
        await this.options.taskStore.initialize()
        await this.options.taskStore.markRunningAsNeedsReview()
        for (const task of await this.options.taskStore.list()) {
          this.tasks.set(task.id, task)
        }
      })()
      this.initializePromise.catch(() => {
        this.initializePromise = undefined
      })
    }
    await this.initializePromise
  }

  async start(request: WorkerRequest): Promise<WorkerTask> {
    await this.initialize()
    if (this.shuttingDown) {
      throw new WorkerError('lifecycle', 'MyLuLu 正在停止，不能启动新任务。')
    }
    const instruction = request.instruction.trim()
    if (!instruction) {
      throw new WorkerError('invalid-request', '任务描述不能为空。')
    }
    const requestedBackend = request.backend
    const computerIntent =
      request.accessMode === 'computer' ||
      isComputerBackendName(requestedBackend) ||
      request.computerMode !== undefined ||
      (request.accessMode === undefined && request.workDirectory !== undefined)
    const effectiveAccess: TicketAccessMode = computerIntent ? 'computer' : 'workspace'
    let computerMode: ComputerExecutionMode | undefined
    let backendName: WorkerBackendName
    if (
      effectiveAccess === 'computer' &&
      this.computerAccessMode === 'disabled'
    ) {
      throw new WorkerError(
        'access',
        'Computer 模式未启用。请先在运行环境中设置 COMPUTER_ACCESS_MODE=enabled。',
      )
    }
    if (
      effectiveAccess === 'computer' &&
      (requestedBackend === undefined ||
        requestedBackend === 'computer' ||
        requestedBackend === 'computer-dsh')
    ) {
      const chosen = chooseComputerMode({
        instruction,
        hasOperations: (request.operations?.length ?? 0) > 0,
        explicitMode: request.computerMode,
        requestedBackend:
          requestedBackend === 'computer-dsh'
            ? 'computer-dsh'
            : requestedBackend === 'computer'
              ? 'computer'
              : undefined,
        available: {
          ops: this.backends.has('computer'),
          dsh: this.backends.has('computer-dsh'),
        },
      })
      if (!chosen) {
        throw new WorkerError(
          'invalid-request',
          '未配置所需的 Computer 后端，请检查 COMPUTER_ACCESS_MODE 与 mylulu-computer profile。',
        )
      }
      backendName = chosen.backend
      computerMode = chosen.mode
    } else {
      backendName =
        requestedBackend ?? (effectiveAccess === 'computer' ? 'computer' : 'codex')
    }
    if (!this.backends.has(backendName)) {
      throw new WorkerError('invalid-request', `未配置 Worker 后端：${backendName}。`)
    }

    let root: string | undefined
    let baseCommit: string | undefined
    let workDirectory: string
    let projectPath: string
    if (effectiveAccess === 'workspace') {
      root = await this.resolveProjectRoot(
        request.projectPath ?? request.workDirectory ?? '',
      )
      projectPath = root
      baseCommit = await this.resolveHead(root)
      workDirectory = ''
    } else {
      const input = request.workDirectory ?? request.projectPath ?? ''
      if (!input.trim()) {
        throw new WorkerError(
          'computer',
          '请明确指定要操作的电脑目录（绝对路径或 ~/ 路径）。',
        )
      }
      workDirectory = await resolveComputerWorkDirectory(input, {
        workingRoot: this.computerWorkingRoot,
        homeDirectory: this.baseEnv.HOME || os.homedir(),
      })
      projectPath = workDirectory
    }

    let operations: ComputerOperation[] | undefined
    if (effectiveAccess === 'computer' && request.operations !== undefined) {
      operations = normalizeComputerOperations(request.operations)
    }

    // Same-source replay at the task layer: never create a second Ticket or
    // Assignment. Conflicting targets are rejected rather than silently mixed.
    if (request.sourceMessageId) {
      const existing = [...this.tasks.values()].find(
        (task) =>
          task.chatId === request.chatId &&
          (task.threadId ?? undefined) === (request.threadId ?? undefined) &&
          task.sourceMessageId === request.sourceMessageId,
      )
      if (existing) {
        const sameTarget =
          existing.backend === backendName &&
          accessModeOf(existing) === effectiveAccess &&
          (effectiveAccess === 'computer'
            ? workDirectoryOf(existing) === workDirectory
            : existing.projectPath === root)
        if (!sameTarget) {
          throw new WorkerError(
            'conflict',
            '同一来源消息已经受理了另一个不同目标的动作；为避免重复或误派发，请另发一条明确指令。',
          )
        }
        return cloneWorkerTask(existing)
      }
    }

    let id: string
    let worktreePath: string
    if (effectiveAccess === 'workspace' && root && baseCommit) {
      const created = await this.createWorktree(root, baseCommit)
      id = created.id
      worktreePath = created.worktreePath
      workDirectory = worktreePath
    } else {
      id = await this.newTaskId()
      worktreePath = workDirectory
    }

    const now = new Date().toISOString()
    const assignmentId = uniqueId('assign')
    const assignment: Assignment = {
      id: assignmentId,
      ticketId: id,
      executor: backendName,
      status: 'running',
      startedAt: now,
      backend: backendName,
      accessMode: effectiveAccess,
      workDirectory,
    }
    const mandate: Mandate = {
      requestedBy: request.requestedBy ?? request.chatId,
      ...(request.sourceMessageId ? { sourceMessageId: request.sourceMessageId } : {}),
      scope: `${effectiveAccess}:${effectiveAccess === 'computer' ? workDirectory : projectPath}`,
      ...(request.userConstraints?.length
        ? { userConstraints: [...request.userConstraints] }
        : {}),
    }
    const subscription: TicketSubscription = {
      active: true,
      source: 'feishu',
      chatId: request.chatId,
      ...(request.chatType === 'group' ? { chatType: 'group' as const } : {}),
      ...(request.threadId ? { threadId: request.threadId } : {}),
      ...(request.sourceMessageId ? { sourceMessageId: request.sourceMessageId } : {}),
      createdAt: now,
    }
    const task: WorkerTask = {
      id,
      ticketId: id,
      source: 'feishu',
      chatId: request.chatId,
      projectPath,
      worktreePath,
      workDirectory,
      accessMode: effectiveAccess,
      ...(computerMode ? { computerMode } : {}),
      ...(request.workerSessionId ? { workerSessionId: request.workerSessionId } : {}),
      ...(baseCommit ? { baseCommit } : {}),
      instruction,
      backend: backendName,
      status: 'starting',
      createdAt: now,
      updatedAt: now,
      assignmentId,
      assignments: [assignment],
      mandate,
      reports: [],
      subscription,
      followUps: [],
      ...(request.chatType === 'group' ? { chatType: 'group' as const } : {}),
      ...(request.threadId ? { threadId: request.threadId } : {}),
      ...(request.sourceMessageId ? { sourceMessageId: request.sourceMessageId } : {}),
      ...(operations ? { operations } : {}),
    }
    this.tasks.set(id, task)
    try {
      await this.options.taskStore.upsert(cloneWorkerTask(task))
    } catch {
      this.tasks.delete(id)
      if (effectiveAccess === 'workspace' && root) {
        await this.removeWorktree(root, worktreePath)
      }
      throw new WorkerError('task-file', '保存任务记录失败，未启动 Worker。')
    }

    const active = createActiveRun()
    this.active.set(id, active)
    task.status = 'running'
    task.startedAt = new Date().toISOString()
    task.updatedAt = task.startedAt
    try {
      await this.persist(task)
    } catch {
      // Keep the in-memory running state; the final state will be persisted later.
    }
    this.tasks.set(id, task)
    if (this.notifier?.notifyStarted) {
      try {
        const cardMessageId = await this.notifier.notifyStarted(cloneWorkerTask(task))
        if (cardMessageId) {
          task.cardMessageId = cardMessageId
          try {
            await this.persist(task)
          } catch {
            // The in-memory card id still lets later notifications update the card.
          }
          this.tasks.set(id, task)
        }
      } catch {
        // Start notification failure must not prevent the worker from running.
      }
    }
    void this.run(task, active)
    return cloneWorkerTask(task)
  }

  async list(chatId?: string, threadId?: string): Promise<WorkerTask[]> {
    await this.initialize()
    const list = [...this.tasks.values()].map(cloneWorkerTask)
    const filtered = list.filter((task) => taskMatches(task, chatId, threadId))
    return filtered.sort(
      (left, right) =>
        right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id),
    )
  }

  async get(
    id: string,
    chatId?: string,
    threadId?: string,
  ): Promise<WorkerTask | undefined> {
    await this.initialize()
    const task = this.tasks.get(id)
    if (!task || !taskMatches(task, chatId, threadId)) return undefined
    return cloneWorkerTask(task)
  }

  async listTickets(chatId?: string, threadId?: string): Promise<Ticket[]> {
    const tasks = await this.list(chatId, threadId)
    return tasks.map(toTicket)
  }

  async getTicket(
    id: string,
    chatId?: string,
    threadId?: string,
  ): Promise<Ticket | undefined> {
    const task = await this.get(id, chatId, threadId)
    return task ? toTicket(task) : undefined
  }

  async stop(
    id: string,
    chatId?: string,
    threadId?: string,
  ): Promise<WorkerTask | undefined> {
    await this.initialize()
    const task = this.tasks.get(id)
    if (!task || !taskMatches(task, chatId, threadId)) return undefined
    const active = this.active.get(id)
    if (!active) {
      if (
        task.status === 'starting' ||
        task.status === 'running' ||
        task.status === 'queued' ||
        task.status === 'waiting' ||
        task.status === 'blocked'
      ) {
        const now = new Date().toISOString()
        task.status = 'stopped'
        task.finishedAt = now
        task.updatedAt = now
        task.stopReason = '用户请求停止'
        this.endCurrentAssignment(task, '用户请求停止')
        const report: WorkerReport = {
          state: 'dropped',
          ...(task.assignmentId ? { assignmentId: task.assignmentId } : {}),
          summary: '用户请求停止任务。',
          at: now,
        }
        task.reports = [...(task.reports ?? []), report]
        task.lastReport = report
        if (task.subscription) task.subscription = { ...task.subscription, active: false }
        await this.options.taskStore.upsert(cloneWorkerTask(task))
        this.tasks.set(id, cloneWorkerTask(task))
        await this.sendFinalNotification(task)
      }
      return cloneWorkerTask(task)
    }

    if (!ACTIVE_TASK_STATUSES.has(task.status)) {
      return cloneWorkerTask(task)
    }
    active.stopRequested = true
    task.status = 'stopped'
    task.finishedAt = new Date().toISOString()
    task.updatedAt = task.finishedAt
    task.stopReason = '用户请求停止'
    this.stopHandle(active)
    this.tasks.set(id, cloneWorkerTask(task))
    await this.options.taskStore.upsert(cloneWorkerTask(task))
    return cloneWorkerTask(task)
  }

  async waitForCompletion(
    id: string,
    chatId?: string,
    threadId?: string,
  ): Promise<WorkerTask | undefined> {
    await this.initialize()
    const task = this.tasks.get(id)
    if (!task || !taskMatches(task, chatId, threadId)) return undefined
    const active = this.active.get(id)
    if (active) await active.done
    return this.get(id, chatId, threadId)
  }

  /**
   * Retry or explicitly continue an ended Ticket by creating a new Assignment.
   * A Ticket can never have two running Assignments, and a stopped Ticket is
   * never silently revived by this method.
   */
  async retryTicket(
    id: string,
    options: {
      chatId?: string
      threadId?: string
      backend?: WorkerBackendName
      computerMode?: ComputerExecutionMode | 'auto'
      operations?: ComputerOperation[]
      instruction?: string
      sourceMessageId?: string
    } = {},
  ): Promise<WorkerTask | undefined> {
    await this.initialize()
    if (this.shuttingDown) {
      throw new WorkerError('lifecycle', 'MyLuLu 正在停止，不能启动新任务。')
    }
    const task = this.tasks.get(id)
    if (!task || !taskMatches(task, options.chatId, options.threadId)) return undefined
    const existingActive = this.active.get(id)
    if (existingActive && ACTIVE_TASK_STATUSES.has(task.status)) {
      throw new WorkerError(
        'conflict',
        `Ticket ${id} 当前有运行中的 Assignment，不能同时启动新的执行，也不会静默替换后端。`,
      )
    }
    if (existingActive) {
      // The previous Assignment already reached a terminal state but its
      // finalization (report persistence/notification) is still finishing.
      // Wait for it so a retry cannot race the previous terminal notification.
      await existingActive.done
      if (this.active.has(id) && ACTIVE_TASK_STATUSES.has(task.status)) {
        throw new WorkerError(
          'conflict',
          `Ticket ${id} 当前有运行中的 Assignment，不能同时启动新的执行。`,
        )
      }
    }
    if (task.status === 'starting' || task.status === 'running') {
      throw new WorkerError(
        'conflict',
        `Ticket ${id} 当前有运行中的 Assignment，不能同时启动新的执行。`,
      )
    }
    const previousBackend = task.backend
    const currentAccess = accessModeOf(task)
    const currentMode: ComputerExecutionMode | undefined =
      currentAccess === 'computer'
        ? task.computerMode ?? (previousBackend === 'computer-dsh' ? 'dsh' : 'ops')
        : undefined
    const supplement = options.instruction?.trim()
    const instruction = supplement
      ? `${task.instruction}\n\n补充要求：\n${supplement}`
      : task.instruction
    let nextBackend: WorkerBackendName = options.backend ?? previousBackend
    let nextAccess: TicketAccessMode = currentAccess
    let nextMode: ComputerExecutionMode | undefined
    if (options.backend === 'computer-dsh') {
      nextBackend = 'computer-dsh'
      nextAccess = 'computer'
      nextMode = 'dsh'
    } else if (options.backend === 'computer') {
      if (currentAccess === 'computer' && currentMode) {
        nextMode =
          options.computerMode === 'ops' || options.computerMode === 'dsh'
            ? options.computerMode
            : currentMode
        nextBackend = nextMode === 'dsh' ? 'computer-dsh' : 'computer'
      } else {
        const chosen = chooseComputerMode({
          instruction: supplement ?? instruction,
          hasOperations: (options.operations?.length ?? 0) > 0,
          explicitMode: options.computerMode,
          requestedBackend: 'computer',
          available: {
            ops: this.backends.has('computer'),
            dsh: this.backends.has('computer-dsh'),
          },
        })
        if (!chosen) {
          throw new WorkerError('invalid-request', '未配置所需的 Computer 后端。')
        }
        nextBackend = chosen.backend
        nextMode = chosen.mode
        nextAccess = 'computer'
      }
    } else if (options.backend === undefined && currentAccess === 'computer') {
      nextBackend = previousBackend
      nextMode = currentMode
      if (
        options.computerMode !== undefined ||
        (currentMode === 'ops' &&
          isComputerBackendName(nextBackend))
      ) {
        const chosen = chooseComputerMode({
          instruction: supplement ?? instruction,
          hasOperations: (options.operations?.length ?? 0) > 0,
          explicitMode: options.computerMode,
          available: {
            ops: this.backends.has('computer'),
            dsh: this.backends.has('computer-dsh'),
          },
        })
        if (chosen) {
          nextBackend = chosen.backend
          nextMode = chosen.mode
        }
      }
    } else if (options.backend === 'dsh' || options.backend === 'codex') {
      nextBackend = options.backend
      nextMode = undefined
      nextAccess = currentAccess
    } else {
      nextBackend = options.backend ?? previousBackend
      nextMode = undefined
    }
    if (!this.backends.has(nextBackend)) {
      throw new WorkerError('invalid-request', `未配置 Worker 后端：${nextBackend}。`)
    }
    if (nextAccess === 'computer' && this.computerAccessMode === 'disabled') {
      throw new WorkerError('access', 'Computer 模式未启用，不能启动 Computer Assignment。')
    }
    const switchingToComputer = nextAccess === 'computer' && currentAccess !== 'computer'
    let workDirectory =
      switchingToComputer
        ? task.projectPath || workDirectoryOf(task)
        : workDirectoryOf(task)
    if (nextAccess === 'computer') {
      workDirectory = await resolveComputerWorkDirectory(workDirectory, {
        workingRoot: this.computerWorkingRoot,
        homeDirectory: this.baseEnv.HOME || os.homedir(),
      })
    } else if (!(await pathExists(workDirectory))) {
      throw new WorkerError('worktree', 'Ticket 工作目录已不存在，无法继续执行。')
    }

    const now = new Date().toISOString()
    const assignmentId = uniqueId('assign')
    const preserveSession =
      nextBackend === previousBackend &&
      (nextBackend === 'dsh' || (nextBackend === 'computer-dsh' && currentMode === 'dsh')) &&
      Boolean(task.workerSessionId)
    if (!preserveSession) delete task.workerSessionId
    const assignment: Assignment = {
      id: assignmentId,
      ticketId: task.id,
      executor: nextBackend,
      status: 'running',
      startedAt: now,
      ...(preserveSession && task.workerSessionId
        ? { sessionId: task.workerSessionId }
        : {}),
      backend: nextBackend,
      accessMode: nextAccess,
      workDirectory,
    }
    task.assignments = [...(task.assignments ?? []), assignment]
    task.assignmentId = assignmentId
    task.backend = nextBackend
    task.accessMode = nextAccess
    task.workDirectory = workDirectory
    task.worktreePath = workDirectory
    let executionInstruction: string | undefined
    if (nextAccess === 'computer' && nextMode) {
      task.projectPath = workDirectory
      task.computerMode = nextMode
      if (nextMode === 'dsh') {
        delete task.operations
        if (preserveSession) {
          // The same DSH Session already has the earlier context; only send
          // the new supplement when one was supplied.
          if (supplement) executionInstruction = supplement
        } else {
          // A fresh DSH Session (including an ops -> dsh upgrade) needs the
          // original task and supplement together for context.
          executionInstruction = instruction
        }
      } else {
        if (options.operations?.length) {
          task.operations = normalizeComputerOperations(options.operations)
        } else if (supplement) {
          const parsed = operationsFromInstruction(supplement)
          if (parsed.length > 0) task.operations = parsed
          else delete task.operations
        } else if (currentMode !== 'ops') {
          delete task.operations
        }
        if (supplement) executionInstruction = supplement
      }
    } else {
      delete task.computerMode
      delete task.operations
    }
    if (executionInstruction) task.executionInstruction = executionInstruction
    else delete task.executionInstruction
    task.instruction = instruction
    task.status = 'running'
    task.startedAt = now
    task.updatedAt = now
    delete task.finishedAt
    delete task.error
    delete task.result
    delete task.changedPaths
    delete task.stopReason
    delete task.finalNotifiedStatus
    delete task.progressNotifiedAt
    if (options.sourceMessageId) {
      task.sourceMessageId = options.sourceMessageId
      task.mandate = {
        ...(task.mandate ?? {
          requestedBy: task.chatId,
          scope: `${nextAccess}:${workDirectory}`,
        }),
        ...(task.mandate?.sourceMessageId || options.sourceMessageId
          ? { sourceMessageId: options.sourceMessageId }
          : {}),
      }
    }
    task.subscription = {
      active: true,
      source: task.subscription?.source ?? 'feishu',
      chatId: task.chatId,
      ...(task.chatType ? { chatType: task.chatType } : {}),
      ...(task.threadId ? { threadId: task.threadId } : {}),
      ...(task.sourceMessageId ? { sourceMessageId: task.sourceMessageId } : {}),
      createdAt: task.subscription?.createdAt ?? task.createdAt,
    }
    try {
      await this.persist(task)
    } catch {
      throw new WorkerError('task-file', '保存 Ticket 重试记录失败，未启动新的 Assignment。')
    }
    this.tasks.set(task.id, cloneWorkerTask(task))
    const active = createActiveRun()
    this.active.set(task.id, active)
    void this.run(task, active)
    return cloneWorkerTask(task)
  }

  async followUp(
    id: string,
    input: FollowUpRequest,
  ): Promise<FollowUpOutcome> {
    await this.initialize()
    const task = this.tasks.get(id)
    if (!task || !taskMatches(task, input.chatId, input.threadId)) {
      return { ok: false, handled: false, error: '没有找到这个 Ticket。' }
    }
    const text = input.text.trim()
    if (!text) {
      return { ok: false, handled: false, error: '补充要求不能为空。' }
    }
    let active = this.active.get(id)
    if (
      active &&
      (task.status === 'waiting' || task.status === 'blocked')
    ) {
      // The executor already reported a waiting/blocked result; let its
      // finalization finish so the follow-up can start a fresh Assignment.
      await active.done.catch(() => undefined)
      active = this.active.get(id)
    }
    if (active?.handle?.isDone?.()) {
      // The executor finished its final turn but the dispatcher has not yet
      // removed the active run. Let finalization settle before deciding
      // whether this is a waiting/blocked resume or an ended Ticket.
      await active.done.catch(() => undefined)
      active = this.active.get(id)
    }
    if (active && !active.handle && active.handleReady) {
      await active.handleReady
      active = this.active.get(id)
    }
    if (!active || !ACTIVE_TASK_STATUSES.has(task.status)) {
      if (
        !active &&
        (task.status === 'waiting' || task.status === 'blocked') &&
        input.text.trim()
      ) {
        try {
          const resumed = await this.retryTicket(id, {
            chatId: input.chatId,
            ...(input.threadId ? { threadId: input.threadId } : {}),
            ...(input.messageId ? { sourceMessageId: input.messageId } : {}),
            instruction: input.text.trim(),
          })
          if (resumed) {
            return {
              ok: true,
              handled: true,
              delivered: 'queued',
              ticket: cloneWorkerTask(resumed),
            }
          }
        } catch (error) {
          return {
            ok: false,
            handled: false,
            ticket: cloneWorkerTask(task),
            error:
              error instanceof Error
                ? error.message
                : '无法继续处于等待/阻塞状态的 Ticket。',
          }
        }
      }
      return {
        ok: false,
        handled: false,
        ended: true,
        ticket: cloneWorkerTask(task),
        error:
          task.status === 'stopped'
            ? 'Ticket 已停止，不会被普通后续消息重新唤醒。'
            : 'Ticket 已结束，后续消息应交回 Coordinator 处理。',
      }
    }
    const now = new Date().toISOString()
    const followUp: TicketFollowUp = {
      text,
      at: now,
      ...(input.messageId ? { messageId: input.messageId } : {}),
      delivery: 'pending',
    }
    task.followUps = [...(task.followUps ?? []), followUp]
    task.updatedAt = now
    if (active.handle?.sendFollowUp) {
      try {
        await active.handle.sendFollowUp(text)
        followUp.delivery = 'delivered'
        task.updatedAt = new Date().toISOString()
        try {
          await this.persist(task)
        } catch {
          // The follow-up was delivered; persistence is retried with the final state.
        }
        this.tasks.set(task.id, cloneWorkerTask(task))
        return {
          ok: true,
          handled: true,
          delivered: 'executor',
          ticket: cloneWorkerTask(task),
        }
      } catch {
        followUp.delivery = 'queued'
      }
    } else {
      followUp.delivery = 'queued'
    }
    try {
      await this.persist(task)
    } catch {
      // Keep the in-memory follow-up queue so it can still be handed to the next Assignment.
    }
    this.tasks.set(task.id, cloneWorkerTask(task))
    return {
      ok: true,
      handled: true,
      delivered: 'queued',
      ticket: cloneWorkerTask(task),
    }
  }

  async recordReport(
    id: string,
    report: WorkerReport,
    options: { status?: WorkerTaskStatus; chatId?: string; threadId?: string } = {},
  ): Promise<WorkerTask | undefined> {
    await this.initialize()
    const task = this.tasks.get(id)
    if (!task || !taskMatches(task, options.chatId, options.threadId)) return undefined
    const now = report.at || new Date().toISOString()
    const nextReport: WorkerReport = {
      ...report,
      at: now,
      ...(report.assignmentId
        ? { assignmentId: report.assignmentId }
        : task.assignmentId
          ? { assignmentId: task.assignmentId }
          : {}),
    }
    task.reports = [...(task.reports ?? []), nextReport]
    task.lastReport = nextReport
    task.updatedAt = now
    if (options.status) {
      const nextStatus = options.status
      task.status = nextStatus
      if (ACTIVE_TASK_STATUSES.has(nextStatus)) {
        task.subscription = {
          active: true,
          source: task.subscription?.source ?? 'feishu',
          chatId: task.chatId,
          ...(task.chatType ? { chatType: task.chatType } : {}),
          ...(task.threadId ? { threadId: task.threadId } : {}),
          ...(task.sourceMessageId ? { sourceMessageId: task.sourceMessageId } : {}),
          createdAt: task.subscription?.createdAt ?? task.createdAt,
        }
      } else {
        task.finishedAt = task.finishedAt ?? now
        if (task.subscription) task.subscription = { ...task.subscription, active: false }
        this.endCurrentAssignment(task, nextReport.summary)
        if (nextStatus === 'failed' || nextStatus === 'needs-review') {
          if (nextReport.summary) task.error = nextReport.summary
        }
      }
    }
    try {
      await this.persist(task)
    } catch {
      // Keep the in-memory report; a later terminal state will persist again.
    }
    this.tasks.set(id, cloneWorkerTask(task))
    return cloneWorkerTask(task)
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true
    const ids = [...this.active.keys()]
    await Promise.allSettled(ids.map((id) => this.stop(id)))
    await Promise.allSettled([...this.active.values()].map((active) => active.done))
  }

  setNotifier(notifier: TaskNotifier): void {
    this.notifier = notifier
    void this.notifyNeedsReview().catch(() => undefined)
  }

  get startNotificationManaged(): boolean {
    return typeof this.notifier?.notifyStarted === 'function'
  }

  private async notifyNeedsReview(): Promise<void> {
    const notifier = this.notifier
    if (!notifier) return
    for (const task of this.tasks.values()) {
      if (task.status !== 'needs-review' || task.finalNotifiedStatus === 'needs-review') {
        continue
      }
      task.finalNotifiedStatus = 'needs-review'
      try {
        await this.persist(task)
      } catch {
        // Keep the in-memory notification state even if persistence failed.
      }
      this.tasks.set(task.id, cloneWorkerTask(task))
      try {
        await notifier.notifyFinal(cloneWorkerTask(task))
      } catch {
        // Notification failure never changes or reruns the task.
      }
    }
  }

  private async sendProgress(task: WorkerTask, active: ActiveRun): Promise<void> {
    if (
      active.stopRequested ||
      (task.status !== 'running' && task.status !== 'starting') ||
      task.progressNotifiedAt
    ) {
      return
    }
    const notifier = this.notifier
    if (!notifier) return
    task.progressNotifiedAt = new Date().toISOString()
    try {
      await this.persist(task)
    } catch {
      // A notification marker failure must not stop the running worker.
    }
    this.tasks.set(task.id, cloneWorkerTask(task))
    if (task.status !== 'running' || active.stopRequested) return
    try {
      await notifier.notifyProgress(cloneWorkerTask(task))
    } catch {
      // Notification failure never changes or reruns the task.
    }
  }

  private async sendFinalNotification(task: WorkerTask): Promise<void> {
    const notifier = this.notifier
    if (!notifier || task.finalNotifiedStatus === task.status) return
    task.finalNotifiedStatus = task.status
    try {
      await this.persist(task)
    } catch {
      // The result remains available in memory and for /result.
    }
    this.tasks.set(task.id, cloneWorkerTask(task))
    try {
      await notifier.notifyFinal(cloneWorkerTask(task))
    } catch {
      // Notification failure never changes or reruns the task.
    }
  }

  private stopHandle(active: ActiveRun): void {
    if (!active.handle) return
    try {
      void Promise.resolve(active.handle.stop()).catch(() => undefined)
    } catch {
      // Process exit settles the task; stopping must not throw asynchronously.
    }
  }

  private async resolveProjectRoot(value: string): Promise<string> {
    if (!value.trim()) {
      throw new WorkerError('invalid-request', '项目路径不能为空。')
    }
    const input = expandProjectPath(value.trim())
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['-C', input, 'rev-parse', '--show-toplevel'],
        {
          timeout: 10_000,
          maxBuffer: 64 * 1024,
          env: { ...sanitizedWorkerEnv(this.baseEnv), GIT_TERMINAL_PROMPT: '0' },
        },
      )
      const root = stdout.trim()
      if (!root) throw new Error('missing git root')
      return path.resolve(root)
    } catch {
      throw new WorkerError(
        'project',
        '无法访问项目路径，或该项目不是 Git 仓库。请提供本机绝对路径或 ~/ 路径。',
      )
    }
  }

  private async resolveHead(root: string): Promise<string> {
    try {
      const { stdout } = await execFileAsync('git', ['-C', root, 'rev-parse', '--verify', 'HEAD'], {
        timeout: 10_000,
        maxBuffer: 64 * 1024,
        env: { ...sanitizedWorkerEnv(this.baseEnv), GIT_TERMINAL_PROMPT: '0' },
      })
      const commit = stdout.trim()
      if (!/^[0-9a-f]{7,64}$/i.test(commit)) throw new Error('invalid head')
      return commit
    } catch {
      throw new WorkerError(
        'project',
        '项目没有可用的 HEAD 提交，无法创建隔离工作区。请先在项目中创建至少一次提交。',
      )
    }
  }

  private async newTaskId(): Promise<string> {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const id = uniqueId('task')
      if (!this.tasks.has(id) && !(await pathExists(path.join(this.worktreeRoot, id)))) {
        return id
      }
    }
    throw new WorkerError('worktree', '无法生成唯一任务 ID，请稍后重试。')
  }

  private async createWorktree(
    root: string,
    baseCommit: string,
  ): Promise<{ id: string; worktreePath: string }> {
    try {
      await mkdir(this.worktreeRoot, { recursive: true, mode: 0o700 })
    } catch {
      throw new WorkerError('worktree', '无法准备 Worker 工作区目录。')
    }

    let id = ''
    let worktreePath = ''
    for (let attempt = 0; attempt < 5; attempt += 1) {
      id = uniqueId('task')
      worktreePath = path.join(this.worktreeRoot, id)
      if (!this.tasks.has(id) && !(await pathExists(worktreePath))) break
      id = ''
    }
    if (!id) {
      throw new WorkerError('worktree', '无法生成唯一任务 ID，请稍后重试。')
    }

    try {
      await execFileAsync(
        'git',
        ['-C', root, 'worktree', 'add', '--detach', worktreePath, baseCommit],
        {
          timeout: 60_000,
          maxBuffer: 1024 * 1024,
          env: { ...sanitizedWorkerEnv(this.baseEnv), GIT_TERMINAL_PROMPT: '0' },
        },
      )
    } catch {
      await this.removeWorktree(root, worktreePath)
      throw new WorkerError(
        'worktree',
        '无法创建隔离工作区，请确认项目是有效的 Git 仓库并且至少有一次提交。',
      )
    }
    return { id, worktreePath }
  }

  private async removeWorktree(root: string, worktreePath: string): Promise<void> {
    try {
      await execFileAsync('git', ['-C', root, 'worktree', 'remove', '--force', worktreePath], {
        timeout: 30_000,
        maxBuffer: 256 * 1024,
        env: { ...sanitizedWorkerEnv(this.baseEnv), GIT_TERMINAL_PROMPT: '0' },
      })
    } catch {
      // The add may have failed before registering the worktree.
    }
    await rm(worktreePath, { recursive: true, force: true }).catch(() => undefined)
  }

  private async persist(task: WorkerTask): Promise<void> {
    await this.options.taskStore.upsert(cloneWorkerTask(task))
  }

  private endCurrentAssignment(task: WorkerTask, error?: string): void {
    const now = new Date().toISOString()
    const assignmentId = task.assignmentId
    if (!assignmentId || !task.assignments) return
    task.assignments = task.assignments.map((assignment) =>
      assignment.id === assignmentId && assignment.status !== 'ended'
        ? {
            ...assignment,
            status: 'ended' as const,
            endedAt: now,
            ...(error ? { error } : {}),
          }
        : assignment,
    )
  }

  private appendReport(
    task: WorkerTask,
    state: WorkerReport['state'],
    options: {
      summary?: string
      question?: string
      tests?: string
      changedPaths?: string[]
      commands?: WorkerResult['commands']
      at?: string
    } = {},
  ): WorkerReport {
    const now = options.at ?? new Date().toISOString()
    const report: WorkerReport = {
      state,
      ...(task.assignmentId ? { assignmentId: task.assignmentId } : {}),
      at: now,
      ...(options.summary ? { summary: options.summary } : {}),
      ...(options.question ? { question: options.question } : {}),
      ...(options.tests ? { tests: options.tests } : {}),
      ...(options.changedPaths?.length
        ? { changedPaths: [...options.changedPaths] }
        : {}),
      ...(options.commands?.length
        ? { commands: options.commands.map((command) => ({ ...command })) }
        : {}),
    }
    task.reports = [...(task.reports ?? []), report]
    task.lastReport = report
    task.updatedAt = now
    return report
  }

  private async finishAssignment(
    task: WorkerTask,
    state: WorkerReport['state'],
    options: {
      summary?: string
      question?: string
      tests?: string
      changedPaths?: string[]
      commands?: WorkerResult['commands']
      final: boolean
    },
  ): Promise<void> {
    this.endCurrentAssignment(task, state === 'failed' || state === 'blocked' ? options.summary : undefined)
    this.appendReport(task, state, {
      ...(options.summary ? { summary: options.summary } : {}),
      ...(options.question ? { question: options.question } : {}),
      ...(options.tests ? { tests: options.tests } : {}),
      ...(options.changedPaths?.length ? { changedPaths: options.changedPaths } : {}),
      ...(options.commands?.length ? { commands: options.commands } : {}),
    })
    if (options.final) {
      task.subscription = task.subscription
        ? { ...task.subscription, active: false }
        : {
            active: false,
            source: task.source ?? 'feishu',
            chatId: task.chatId,
            ...(task.chatType ? { chatType: task.chatType } : {}),
            ...(task.threadId ? { threadId: task.threadId } : {}),
            ...(task.sourceMessageId ? { sourceMessageId: task.sourceMessageId } : {}),
            createdAt: task.createdAt,
          }
      task.finishedAt = task.finishedAt ?? new Date().toISOString()
      task.updatedAt = new Date().toISOString()
    }
  }

  private async startContinuation(
    task: WorkerTask,
    followUps: TicketFollowUp[],
  ): Promise<boolean> {
    if (followUps.length === 0 || this.shuttingDown) return false
    const now = new Date().toISOString()
    const assignmentId = uniqueId('assign')
    const accessMode = accessModeOf(task)
    const workDirectory = workDirectoryOf(task)
    const assignment: Assignment = {
      id: assignmentId,
      ticketId: task.id,
      executor: task.backend,
      status: 'running',
      startedAt: now,
      backend: task.backend,
      accessMode,
      workDirectory,
    }
    const text = followUps.map((item) => item.text).join('\n')
    if (task.backend === 'computer-dsh' && task.workerSessionId) {
      assignment.sessionId = task.workerSessionId
    }
    task.assignments = [...(task.assignments ?? []), assignment]
    task.assignmentId = assignmentId
    task.status = 'running'
    task.startedAt = now
    task.updatedAt = now
    task.instruction = `${task.instruction}\n\n补充要求：\n${text}`
    if (task.backend === 'computer-dsh') {
      task.computerMode = 'dsh'
      task.executionInstruction = text
    } else if (task.backend === 'computer') {
      const operations = operationsFromInstruction(text)
      if (operations.length > 0) task.operations = operations
      else delete task.operations
      task.executionInstruction = text
    }
    for (const item of task.followUps ?? []) {
      if (item.delivery === 'queued' || item.delivery === 'pending') {
        item.delivery = 'delivered'
      }
    }
    task.subscription = {
      active: true,
      source: task.subscription?.source ?? 'feishu',
      chatId: task.chatId,
      ...(task.chatType ? { chatType: task.chatType } : {}),
      ...(task.threadId ? { threadId: task.threadId } : {}),
      ...(task.sourceMessageId ? { sourceMessageId: task.sourceMessageId } : {}),
      createdAt: task.subscription?.createdAt ?? task.createdAt,
    }
    try {
      await this.persist(task)
    } catch {
      // Keep the continuation in memory and try to persist the terminal state later.
    }
    this.tasks.set(task.id, cloneWorkerTask(task))
    const nextActive = createActiveRun()
    this.active.set(task.id, nextActive)
    void this.run(task, nextActive)
    return true
  }

  private async run(task: WorkerTask, active: ActiveRun): Promise<void> {
    let continuationStarted = false
    try {
      if (active.stopRequested) return

      const backend = this.backends.get(task.backend)
      if (!backend) {
        throw new WorkerRunError('backend', `未配置 Worker 后端：${task.backend}。`)
      }
      const accessMode = accessModeOf(task)
      const workDirectory = workDirectoryOf(task)
      const spec: WorkerSpec = {
        taskId: task.id,
        chatId: task.chatId,
        projectPath: task.projectPath,
        worktreePath: task.worktreePath,
        workDirectory,
        accessMode,
        instruction: task.executionInstruction ?? task.instruction,
        backend: task.backend,
        ...(task.computerMode ? { computerMode: task.computerMode } : {}),
        ...(task.threadId ? { threadId: task.threadId } : {}),
        ...(task.sourceMessageId ? { sourceMessageId: task.sourceMessageId } : {}),
        ...(task.operations ? { operations: task.operations } : {}),
        timeoutMs: this.timeoutMs,
        ...(task.workerSessionId &&
        (task.backend === 'dsh' || task.backend === 'computer-dsh')
          ? { workerSessionId: task.workerSessionId }
          : {}),
        onSessionId: (sessionId) => {
          if (!sessionId) return
          task.workerSessionId = sessionId
          if (task.assignments && task.assignmentId) {
            task.assignments = task.assignments.map((assignment) =>
              assignment.id === task.assignmentId && !assignment.sessionId
                ? { ...assignment, sessionId }
                : assignment,
            )
          }
          task.updatedAt = new Date().toISOString()
          this.tasks.set(task.id, task)
          return this.persist(task).catch(() => undefined)
        },
      }
      const handle = await backend.start(spec)
      active.handle = handle
      active.resolveHandleReady()
      if (active.stopRequested || active.timedOut) this.stopHandle(active)

      active.timeoutTimer = setTimeout(() => {
        active.timedOut = true
        this.stopHandle(active)
      }, this.timeoutMs)
      active.timeoutTimer.unref?.()
      if (this.progressDelayMs > 0) {
        active.progressTimer = setTimeout(() => {
          active.progressTask = this.sendProgress(task, active).catch(() => undefined)
        }, this.progressDelayMs)
        active.progressTimer.unref?.()
      }

      const result = await handle.wait()
      if (active.stopRequested) return
      if (active.timedOut) {
        task.status = 'failed'
        task.error = 'Worker 任务超时，已终止。'
        return
      }
      task.status = 'completed'
      task.result = limitWorkerResult(result.result)
      if (result.workerSessionId) task.workerSessionId = result.workerSessionId
      if (result.changedPaths) task.changedPaths = result.changedPaths
      if (result.commands) active.commands = result.commands
      if (task.assignments && task.assignmentId) {
        task.assignments = task.assignments.map((assignment) =>
          assignment.id === task.assignmentId && result.workerSessionId
            ? { ...assignment, sessionId: result.workerSessionId }
            : assignment,
        )
      }
      task.updatedAt = new Date().toISOString()
      if (result.report) active.pendingReport = result.report

      if (result.report?.state === 'waiting' || result.report?.state === 'blocked') {
        task.status = result.report.state
        task.result = result.report.summary ?? task.result
        const deferredReason = result.report.question ?? result.report.summary
        if (deferredReason) task.error = deferredReason
        task.updatedAt = new Date().toISOString()
        return
      }
      if (result.report?.state === 'failed') {
        task.status = 'failed'
        task.result = result.report.summary ?? task.result
        task.error = result.report.summary ?? 'DSH Computer 任务执行失败。'
        task.updatedAt = new Date().toISOString()
        return
      }
      if (result.report?.state === 'dropped') {
        task.status = 'stopped'
        task.stopReason = 'DSH Computer 任务被中止'
        task.result = result.report.summary ?? task.result
        task.updatedAt = new Date().toISOString()
        return
      }

      const queuedFollowUps = (task.followUps ?? []).filter(
        (item) => item.delivery === 'queued' || item.delivery === 'pending',
      )
      if (queuedFollowUps.length > 0 && !this.shuttingDown) {
        // Finish the old Assignment and hand queued follow-ups to a new one on
        // the same Ticket. No final notification is sent between Assignments.
        await this.finishAssignment(task, 'ready', {
          ...(task.result ? { summary: task.result } : {}),
          ...(result.changedPaths ? { changedPaths: result.changedPaths } : {}),
          ...(result.commands ? { commands: result.commands } : {}),
          final: false,
        })
        delete task.result
        delete task.error
        delete task.finalNotifiedStatus
        delete task.progressNotifiedAt
        continuationStarted = await this.startContinuation(task, queuedFollowUps)
        if (!continuationStarted) {
          continuationStarted = false
        }
      }
    } catch (error) {
      if (task.status === 'stopped' || active.stopRequested) return
      task.status = 'failed'
      if (active.timedOut) {
        task.error = 'Worker 任务超时，已终止。'
      } else if (error instanceof WorkerRunError || error instanceof WorkerError) {
        task.error = error.message
      } else {
        task.error = 'Worker 任务执行失败，请检查工作区和 Worker 配置。'
      }
      task.updatedAt = new Date().toISOString()
    } finally {
      active.resolveHandleReady()
      if (active.timeoutTimer) clearTimeout(active.timeoutTimer)
      if (active.progressTimer) clearTimeout(active.progressTimer)
      if (continuationStarted) {
        await active.progressTask
        if (this.active.get(task.id) === active) this.active.delete(task.id)
        active.resolveDone()
        return
      }
      if (task.status === 'starting' || task.status === 'running' || task.status === 'queued') {
        task.status = 'failed'
        task.error = 'Worker 任务没有正常完成。'
      }
      const finalState =
        task.status === 'stopped'
          ? 'dropped'
          : reportStateForStatus(task.status as Parameters<typeof reportStateForStatus>[0])
      const deferredState = task.status === 'waiting' || task.status === 'blocked'
      await this.finishAssignment(task, finalState, {
        ...(task.result || task.error ? { summary: task.result ?? task.error } : {}),
        ...(active.pendingReport?.question
          ? { question: active.pendingReport.question }
          : {}),
        ...(active.pendingReport?.tests
          ? { tests: active.pendingReport.tests }
          : {}),
        ...(task.changedPaths?.length ? { changedPaths: task.changedPaths } : {}),
        ...(active.commands?.length ? { commands: active.commands } : {}),
        final: !deferredState,
      })
      try {
        await this.persist(task)
      } catch {
        // Keep the in-memory status available for /status and /result.
      }
      const snapshot = cloneWorkerTask(task)
      this.tasks.set(task.id, snapshot)
      // Persist and expose the terminal state before waiting for a slow
      // progress update; the final notification still waits for it so the
      // card cannot be overwritten by an out-of-order progress update.
      await active.progressTask
      await this.sendFinalNotification(task)
      if (this.active.get(task.id) === active) this.active.delete(task.id)
      try {
        await this.options.onComplete?.(snapshot)
      } catch {
        // Completion reporting must not change the task outcome.
      }
      active.resolveDone()
    }
  }
}
