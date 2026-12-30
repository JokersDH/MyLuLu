import { randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import type { StoredAttachment } from '../attachments/store.js'
import type { ProjectStore } from '../projects/registry.js'
import { isValidTime, zonedDateTimeToUtc } from '../schedules/time.js'
import type {
  ScheduleManager,
  ScheduleRecord,
} from '../schedules/types.js'
import type { SkillDocument, SkillStore } from '../skills/store.js'
import { ActionGuard } from '../tools/action-guard.js'
import type { ToolActionLedger, ToolActionResult } from '../tools/action-ledger.js'
import { normalizeInstructionTarget } from '../tools/request-policy.js'
import type {
  WorkerBackendName,
  WorkerManager,
  WorkerTask,
} from '../workers/types.js'
import type { ComputerOperation } from '../workers/types.js'
import type { ComputerModeSelection } from '../workers/types.js'
import { isComputerBackendName } from '../workers/computer-mode.js'
import {
  normalizeComputerOperations,
  resolveComputerWorkDirectory,
} from '../workers/computer.js'
import type {
  ConversationContextStore,
  ConversationReferences,
} from './conversation-context.js'
import type { Sessions } from './session.js'
import { conversationKey, type ConversationScope } from './scope.js'

export interface OperationActor {
  scope: ConversationScope
  sourceMessageId?: string
  userText?: string
}

export interface StartWorkerInput {
  actor: OperationActor
  projectInput?: string
  backend?: WorkerBackendName
  instruction: string
  skillName?: string
  attachments?: StoredAttachment[]
  /** For natural-language turns this retains user constraints such as "不要提交". */
  appendUserText?: boolean
  accessMode?: 'workspace' | 'computer'
  workDirectory?: string
  operations?: ComputerOperation[]
  computerMode?: ComputerModeSelection
}

export type StartWorkerOutcome =
  | { ok: true; task: WorkerTask; result: ToolActionResult; replayed?: boolean }
  | { ok: false; clarify?: boolean; error: string }

export interface CreateScheduleInput {
  actor: OperationActor
  kind: 'once' | 'daily'
  localDate?: string
  localTime: string
  backend?: WorkerBackendName
  projectInput?: string
  instruction: string
  timezone: string
  catchUp?: boolean
}

export type CreateScheduleOutcome =
  | { ok: true; record: ScheduleRecord; result: ToolActionResult; replayed?: boolean }
  | { ok: false; clarify?: boolean; error: string }

export interface BusinessOperationsOptions {
  workers?: WorkerManager | undefined
  schedules?: ScheduleManager | undefined
  projects?: ProjectStore | undefined
  skills?: SkillStore | undefined
  context?: ConversationContextStore | undefined
  sessions?: Sessions | undefined
  ledger?: ToolActionLedger | undefined
  actionGuard?: ActionGuard | undefined
  logger?: { warn(line: string): void; error(line: string): void } | undefined
  computerWorkingRoot?: string
  computerAccessMode?: 'enabled' | 'disabled'
}

function expandHome(value: string): string {
  const home = process.env.HOME || os.homedir()
  if (value === '~') return home
  if (value.startsWith('~/')) return path.join(home, value.slice(2))
  return value
}

function attachmentAppendix(attachments: StoredAttachment[]): string {
  if (attachments.length === 0) return ''
  return [
    '',
    '本轮关联附件（已保存到本机 Bot Home；请使用以下本地路径）：',
    ...attachments.map(
      (item) => `- ${item.kind === 'image' ? '图片' : '文件'}：${item.path}`,
    ),
  ].join('\n')
}

function workerResult(task: WorkerTask, replayed = false): ToolActionResult {
  return {
    ok: true,
    ...(replayed ? { replayed: true } : {}),
    taskId: task.id,
    id: task.id,
    ticketId: task.ticketId ?? task.id,
    status: task.status,
    backend: task.backend,
    accessMode:
      task.accessMode ?? (isComputerBackendName(task.backend) ? 'computer' : 'workspace'),
    ...(task.computerMode ? { computerMode: task.computerMode } : {}),
    projectPath: task.projectPath,
    worktreePath: task.worktreePath,
    workDirectory: task.workDirectory ?? task.worktreePath,
    ...(task.baseCommit ? { baseCommit: task.baseCommit } : {}),
  }
}

function scheduleResult(record: ScheduleRecord, replayed = false): ToolActionResult {
  return {
    ok: true,
    ...(replayed ? { replayed: true } : {}),
    id: record.id,
    status: record.status,
    backend: record.backend,
    kind: record.kind,
    timezone: record.timezone,
    nextRunAt: record.nextRunAt ?? null,
    ...(record.runAt ? { runAt: record.runAt } : {}),
    ...(record.dailyTime ? { dailyTime: record.dailyTime } : {}),
  }
}

function scheduleMatches(
  record: ScheduleRecord,
  expected: {
    kind: 'once' | 'daily'
    localDate?: string
    localTime: string
    backend: WorkerBackendName
    projectPath?: string
    timezone: string
  },
): boolean {
  if (
    record.kind !== expected.kind ||
    record.backend !== expected.backend ||
    record.timezone !== expected.timezone ||
    (record.projectPath ?? undefined) !== (expected.projectPath ?? undefined)
  ) {
    return false
  }
  if (expected.kind === 'daily') return record.dailyTime === expected.localTime
  const runAt = zonedDateTimeToUtc(
    expected.localDate ?? '',
    expected.localTime,
    expected.timezone,
  )
  return Boolean(runAt && record.runAt === runAt.toISOString())
}

/**
 * Shared business operations for slash commands, card callbacks and DSH tools.
 * Inputs arrive from different parsers, but all side effects and source
 * replay checks converge here on the existing Worker/Schedule/Session stores.
 */
export class BusinessOperations {
  private readonly guard: ActionGuard
  private readonly resetTurns = new Set<string>()

  constructor(private readonly options: BusinessOperationsOptions) {
    this.guard =
      options.actionGuard ??
      new ActionGuard(options.ledger)
  }

  private async references(actor: OperationActor): Promise<ConversationReferences> {
    if (!this.options.context) return {}
    try {
      return await this.options.context.get(conversationKey(actor.scope))
    } catch {
      return {}
    }
  }

  private sourceKey(actor: OperationActor, operation: string): string {
    const source = actor.sourceMessageId ?? `nosource:${randomUUID()}`
    return `${conversationKey(actor.scope)}|${source}|${operation}`
  }

  async resolveProject(
    input: string | undefined,
    previous: string | undefined,
  ): Promise<
    | { ok: true; projectPath: string; backend?: WorkerBackendName; displayName?: string }
    | { ok: false; clarify?: boolean; error: string }
  > {
    if (this.options.projects) {
      const resolved = await this.options.projects.resolve(input, previous)
      if (!resolved.ok || !resolved.projectPath) {
        return {
          ok: false,
          ...(resolved.clarify ? { clarify: true } : {}),
          error: resolved.error ?? '无法解析项目。',
        }
      }
      return {
        ok: true,
        projectPath: resolved.projectPath,
        ...(resolved.backend ? { backend: resolved.backend } : {}),
        ...(resolved.displayName ? { displayName: resolved.displayName } : {}),
      }
    }
    const candidate = (input ?? previous)?.trim()
    if (!candidate) {
      return {
        ok: false,
        clarify: true,
        error: '需要先明确项目。请提供已注册的项目名、别名或本机 Git 项目绝对路径。',
      }
    }
    let resolvedPath = path.resolve(expandHome(candidate))
    try {
      resolvedPath = await realpath(resolvedPath)
    } catch {
      // Keep the resolved input for legacy/non-existent path handling.
    }
    return { ok: true, projectPath: resolvedPath }
  }

  async startWorker(input: StartWorkerInput): Promise<StartWorkerOutcome> {
    if (input.actor.scope.chatType === 'group') {
      return { ok: false, error: '项目操作请在私聊中使用' }
    }
    const workers = this.options.workers
    if (!workers) return { ok: false, error: 'Worker 未启用。' }
    const instruction = input.instruction.trim()
    if (!instruction) return { ok: false, error: '任务描述不能为空。' }
    const references = await this.references(input.actor)
    const computerRequested =
      input.accessMode === 'computer' ||
      input.backend === 'computer' ||
      input.backend === 'computer-dsh' ||
      input.computerMode !== undefined ||
      input.workDirectory !== undefined
    if (computerRequested && this.options.computerAccessMode === 'disabled') {
      return {
        ok: false,
        error: 'Computer 模式未启用。请先在运行环境中设置 COMPUTER_ACCESS_MODE=enabled。',
      }
    }
    let projectPath: string
    let displayName: string | undefined
    let backend: WorkerBackendName
    let computerWorkDirectory: string | undefined
    let operations: ComputerOperation[] | undefined
    if (computerRequested) {
      const rawPath =
        input.workDirectory ??
        input.projectInput ??
        references.lastProject
      if (!rawPath?.trim()) {
        return {
          ok: false,
          clarify: true,
          error: '请明确告诉我要操作哪个电脑目录（绝对路径、~/ 路径或 Desktop 等目录名）。',
        }
      }
      try {
        computerWorkDirectory = await resolveComputerWorkDirectory(rawPath, {
          workingRoot:
            this.options.computerWorkingRoot ||
            process.env.COMPUTER_WORKING_ROOT ||
            process.env.HOME ||
            os.homedir(),
          homeDirectory: process.env.HOME || os.homedir(),
        })
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : '无法访问指定的电脑目录。',
        }
      }
      projectPath = computerWorkDirectory
      backend = input.backend ?? 'computer'
      operations =
        input.operations !== undefined
          ? normalizeComputerOperations(input.operations)
          : undefined
      if (!operations?.length) operations = undefined
    } else {
      const resolved = await this.resolveProject(input.projectInput, references.lastProject)
      if (!resolved.ok) return resolved
      projectPath = resolved.projectPath
      displayName = resolved.displayName
      backend = input.backend ?? resolved.backend ?? 'codex'
    }
    const skillName = input.skillName?.trim()
    let skillDocument: SkillDocument | undefined
    if (skillName) {
      if (!this.options.skills) return { ok: false, error: '技能未启用。' }
      const skill = await this.options.skills.read(skillName)
      if (!skill.ok) return { ok: false, error: skill.error }
      if (skill.skill.type !== '项目') {
        return {
          ok: false,
          error: '只有类型为“项目”的技能才能作为 Worker 技能；对话型、未知或缺少类型的技能不能启动任务。',
        }
      }
      skillDocument = skill.skill
    }
    const target = [
      'worker',
      projectPath,
      backend,
      computerRequested ? 'computer' : 'workspace',
      computerRequested
        ? input.computerMode ??
          (input.backend === 'computer-dsh' ? 'dsh' : 'auto')
        : '',
      computerRequested && operations ? JSON.stringify(operations) : '',
      skillName ?? '',
      normalizeInstructionTarget(instruction),
    ].join('|')
    return this.guard.run(
      this.sourceKey(input.actor, 'worker_start'),
      target,
      async (): Promise<ToolActionResult> => {
        const visible = await workers.list(input.actor.scope.chatId, input.actor.scope.threadId)
        if (input.actor.sourceMessageId) {
          const existing = visible.find(
            (task) => task.sourceMessageId === input.actor.sourceMessageId,
          )
          if (existing) {
            if (existing.projectPath !== projectPath || existing.backend !== backend) {
              return {
                ok: false,
                clarify: true,
                error:
                  '同一来源消息已经受理了另一个不同目标的动作；为避免重复或误派发，请另发一条明确指令。',
              }
            }
            const replay = { ...workerResult(existing, true), task: existing } as ToolActionResult
            return replay
          }
        }
        let finalInstruction = instruction
        if (input.appendUserText !== false && input.actor.userText?.trim()) {
          const original = input.actor.userText.trim()
          if (!finalInstruction.includes(original)) {
            finalInstruction = `${finalInstruction}\n\n用户原始消息（任务要求与限制以此为准）：\n${original}`
          }
        }
        if (input.attachments?.length) {
          finalInstruction = `${finalInstruction}\n${attachmentAppendix(input.attachments)}`
        }
        if (skillDocument) {
          finalInstruction = [
            finalInstruction,
            '',
            `<skill name="${skillDocument.name}"${skillDocument.truncated ? ' truncated="true"' : ''}>`,
            skillDocument.body,
            '</skill>',
          ].join('\n')
        }
        const task = await workers.start({
          chatId: input.actor.scope.chatId,
          projectPath,
          ...(computerRequested
              ? {
                accessMode: 'computer' as const,
                workDirectory: computerWorkDirectory ?? projectPath,
                ...(input.computerMode
                  ? { computerMode: input.computerMode }
                  : input.backend === 'computer-dsh'
                    ? { computerMode: 'dsh' as const }
                    : {}),
                ...(operations ? { operations } : {}),
              }
            : {}),
          instruction: finalInstruction,
          backend,
          ...(input.actor.scope.chatType === 'group' ? { chatType: 'group' as const } : {}),
          ...(input.actor.scope.threadId ? { threadId: input.actor.scope.threadId } : {}),
          ...(input.actor.sourceMessageId
            ? { sourceMessageId: input.actor.sourceMessageId }
            : {}),
        })
        try {
          await this.options.context?.update(conversationKey(input.actor.scope), {
            lastTaskId: task.id,
            lastProject: displayName ?? projectPath,
            ...(skillName ? { lastSkill: skillName } : {}),
          })
          await this.options.context?.clearPendingAction(conversationKey(input.actor.scope))
        } catch {
          // Business success is not undone by a reference-store failure.
        }
        return {
          ...workerResult(task, false),
          ...(skillName ? { skill: skillName } : {}),
          task,
          note: computerRequested
            ? 'Computer 任务已在指定目录后台启动；启动通知和最终结果由 MyLuLu 自动发送，不要重复发送启动卡片。'
            : '任务已在隔离 worktree 中后台启动；启动通知和最终结果由 MyLuLu 自动发送，不要重复发送启动卡片。',
        } as ToolActionResult
      },
    ).then((result) => {
      if (result.ok) {
        const task = (result as ToolActionResult & { task?: WorkerTask }).task
        if (task) {
          return {
            ok: true,
            task,
            result,
            ...(result.replayed ? { replayed: true } : {}),
          } as StartWorkerOutcome
        }
      }
      return {
        ok: false,
        ...(result.clarify ? { clarify: true } : {}),
        error: typeof result.error === 'string' ? result.error : '启动 Worker 失败。',
      } as StartWorkerOutcome
    })
  }

  async createSchedule(input: CreateScheduleInput): Promise<CreateScheduleOutcome> {
    if (input.actor.scope.chatType === 'group' && (input.backend === 'codex' || input.projectInput)) {
      return { ok: false, error: '项目操作请在私聊中使用' }
    }
    const schedules = this.options.schedules
    if (!schedules) return { ok: false, error: '定时任务未启用。' }
    const kind = input.kind
    const localTime = input.localTime
    if (!isValidTime(localTime)) return { ok: false, error: '计划时间应为 HH:mm（00:00–23:59）。' }
    if (kind === 'once' && (!input.localDate || !/^\d{4}-\d{2}-\d{2}$/.test(input.localDate))) {
      return { ok: false, error: '一次性计划需要 YYYY-MM-DD 格式的日期。' }
    }
    const instruction = input.instruction.trim()
    if (!instruction) return { ok: false, error: '缺少提醒或计划内容。' }
    const backend: WorkerBackendName = input.backend ?? 'dsh'
    let projectPath: string | undefined
    if (backend === 'codex') {
      const references = await this.references(input.actor)
      const resolved = await this.resolveProject(input.projectInput, references.lastProject)
      if (!resolved.ok) return resolved
      projectPath = resolved.projectPath
    }
    const target = [
      'schedule',
      kind,
      kind === 'once' ? input.localDate ?? '' : '-',
      localTime,
      backend,
      projectPath ?? '',
      input.timezone,
    ].join('|')
    return this.guard.run(
      this.sourceKey(input.actor, 'schedule_create'),
      target,
      async (): Promise<ToolActionResult> => {
        const visible = await schedules.list(input.actor.scope.chatId, input.actor.scope.threadId)
        if (input.actor.sourceMessageId) {
          const existing = visible.find(
            (record) => record.sourceMessageId === input.actor.sourceMessageId,
          )
          if (existing) {
            if (
              !scheduleMatches(existing, {
                kind,
                ...(input.localDate ? { localDate: input.localDate } : {}),
                localTime,
                backend,
                ...(projectPath ? { projectPath } : {}),
                timezone: input.timezone,
              })
            ) {
              return {
                ok: false,
                clarify: true,
                error:
                  '同一来源消息已经受理了另一个不同目标的动作；为避免重复或误派发，请另发一条明确指令。',
              }
            }
            return { ...scheduleResult(existing, true), record: existing } as ToolActionResult
          }
        }
        const record = await schedules.create({
          chatId: input.actor.scope.chatId,
          backend,
          timezone: input.timezone,
          catchUp: input.catchUp ?? false,
          timing:
            kind === 'once'
              ? { kind: 'once', localDate: input.localDate ?? '', localTime }
              : { kind: 'daily', localTime },
          instruction,
          ...(projectPath ? { projectPath } : {}),
          ...(input.actor.scope.chatType === 'group' ? { chatType: 'group' as const } : {}),
          ...(input.actor.scope.threadId ? { threadId: input.actor.scope.threadId } : {}),
          ...(input.actor.sourceMessageId ? { sourceMessageId: input.actor.sourceMessageId } : {}),
        })
        return { ...scheduleResult(record, false), record } as ToolActionResult
      },
    ).then((result) => {
      if (result.ok) {
        const record = (result as ToolActionResult & { record?: ScheduleRecord }).record
        if (record) {
          return {
            ok: true,
            record,
            result,
            ...(result.replayed ? { replayed: true } : {}),
          } as CreateScheduleOutcome
        }
      }
      return {
        ok: false,
        ...(result.clarify ? { clarify: true } : {}),
        error: typeof result.error === 'string' ? result.error : '创建定时计划失败。',
      } as CreateScheduleOutcome
    })
  }

  private resetTurnKey(scope: ConversationScope, sourceMessageId: string | undefined): string {
    return `${conversationKey(scope)}|${sourceMessageId ?? ''}`
  }

  /** True when the current turn itself completed a natural-language reset. */
  consumeSessionReset(scope: ConversationScope): boolean {
    if (!scope.sourceMessageId) return false
    const key = this.resetTurnKey(scope, scope.sourceMessageId)
    if (!this.resetTurns.has(key)) return false
    this.resetTurns.delete(key)
    return true
  }

  async resetConversation(actor: OperationActor): Promise<ToolActionResult> {
    const key = conversationKey(actor.scope)
    if (this.options.context) {
      try {
        await this.options.context.clear(key)
      } catch {
        return { ok: false, error: '清除会话引用失败，请稍后重试。' }
      }
    }
    if (this.options.sessions) {
      try {
        await this.options.sessions.clear(key)
      } catch {
        return { ok: false, error: '清除会话记录失败，请稍后重试。' }
      }
    }
    if (actor.sourceMessageId) {
      this.resetTurns.add(this.resetTurnKey(actor.scope, actor.sourceMessageId))
    }
    return { ok: true, message: '已开启新对话' }
  }
}
