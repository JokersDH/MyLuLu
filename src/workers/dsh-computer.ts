import os from 'node:os'
import path from 'node:path'

import { resolveComputerWorkDirectory } from './computer.js'
import { WorkerProcess, sanitizedWorkerEnv } from './process.js'
import {
  WorkerRunError,
  type WorkerBackend,
  type WorkerHandle,
  type WorkerResult,
  type WorkerSpec,
} from './types.js'
import type { WorkerReport } from '../tickets/types.js'

const DEFAULT_KILL_GRACE_MS = 5_000
const DEFAULT_MAX_STDOUT_BYTES = 4 * 1024 * 1024
const REPORT_STATES = new Set<WorkerReport['state']>([
  'progress',
  'waiting',
  'ready',
  'blocked',
  'failed',
  'dropped',
])

export interface DshComputerBackendOptions {
  dshHome: string
  profile?: string
  command?: string
  commandArgs?: string[]
  env?: NodeJS.ProcessEnv
  killGraceMs?: number
  workingRoot?: string
  homeDirectory?: string
  maxStdoutBytes?: number
  /**
   * Append a short report convention to the prompt so a real DSH agent can
   * signal waiting/blocked explicitly. Disabled by default for predictable
   * stdin in programmatic callers and the internal runtime enables it.
   */
  reportGuidance?: boolean
}

interface ReportMarker {
  state?: WorkerReport['state']
  summary?: string
  question?: string
  tests?: string
  changedPaths?: string[]
  commands?: WorkerReport['commands']
}

interface TurnOutcome {
  sessionId: string
  text: string
  state: WorkerReport['state']
  summary: string
  question?: string
  tests?: string
  changedPaths: string[]
  commands?: WorkerReport['commands']
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function extractChangedPaths(tool: string, input: unknown): string[] {
  if (!isRecord(input)) return []
  const paths: string[] = []
  const filePath =
    typeof input.file_path === 'string'
      ? input.file_path
      : typeof input.path === 'string'
        ? input.path
        : undefined
  if (tool === 'write' || tool === 'edit' || tool === 'apply_patch') {
    if (filePath) paths.push(filePath)
  }
  if (tool === 'apply_patch') {
    const patch =
      typeof input.patch === 'string'
        ? input.patch
        : typeof input.input === 'string'
          ? input.input
          : typeof input.content === 'string'
            ? input.content
            : ''
    for (const match of patch.matchAll(
      /^\*\*\* (?:Add File|Update File|Delete File|Move to):\s*(.+?)\s*$/gm,
    )) {
      if (match[1]) paths.push(match[1])
    }
  }
  return paths
}

function parseReportMarker(value: unknown): ReportMarker | undefined {
  if (!isRecord(value)) return undefined
  const marker: ReportMarker = {}
  if (typeof value.state === 'string' && REPORT_STATES.has(value.state as WorkerReport['state'])) {
    marker.state = value.state as WorkerReport['state']
  }
  if (typeof value.summary === 'string') marker.summary = value.summary
  if (typeof value.question === 'string') marker.question = value.question
  if (typeof value.tests === 'string') marker.tests = value.tests
  if (
    Array.isArray(value.changedPaths) &&
    value.changedPaths.every((item) => typeof item === 'string')
  ) {
    marker.changedPaths = value.changedPaths.filter((item: string) => item.trim())
  }
  if (Array.isArray(value.commands)) {
    const commands: NonNullable<WorkerReport['commands']> = []
    for (const item of value.commands) {
      if (!isRecord(item)) continue
      if (
        typeof item.command !== 'string' ||
        !Array.isArray(item.args) ||
        !item.args.every((arg) => typeof arg === 'string') ||
        (item.exitCode !== null &&
          (typeof item.exitCode !== 'number' || !Number.isInteger(item.exitCode))) ||
        (item.timedOut !== undefined && typeof item.timedOut !== 'boolean') ||
        (item.stdout !== undefined && typeof item.stdout !== 'string')
      ) {
        continue
      }
      commands.push({
        command: item.command,
        args: [...item.args],
        exitCode: item.exitCode as number | null,
        ...(typeof item.timedOut === 'boolean' ? { timedOut: item.timedOut } : {}),
        ...(typeof item.stdout === 'string' ? { stdout: item.stdout } : {}),
      })
    }
    if (commands.length > 0) marker.commands = commands
  }
  return Object.keys(marker).length > 0 ? marker : undefined
}

function extractReportMarker(text: string): { cleanText: string; marker?: ReportMarker } {
  let cleanText = text
  let marker: ReportMarker | undefined
  const patterns: RegExp[] = [
    /<mylulu-report>([\s\S]*?)<\/mylulu-report>/i,
    /```(?:mylulu-report|json)?\s*\n?MYLULU_REPORT\s*[:=]?\s*(\{[\s\S]*?\})\s*\n?```/i,
    /(?:^|\n)\s*MYLULU_REPORT\s*[:=]?\s*(\{[^\n]*\})/i,
  ]
  for (const pattern of patterns) {
    const match = pattern.exec(cleanText)
    if (!match?.[0] || !match[1]) continue
    try {
      const parsed = parseReportMarker(JSON.parse(match[1]))
      if (parsed) {
        marker = parsed
        cleanText = cleanText.replace(match[0], '').trim()
        break
      }
    } catch {
      // Ignore malformed marker text; the raw answer remains usable.
    }
  }
  return {
    cleanText: cleanText.replace(/\n{3,}/g, '\n\n').trim(),
    ...(marker ? { marker } : {}),
  }
}

function normalizeChangedPath(workDirectory: string, raw: string): string {
  const absolute = path.isAbsolute(raw)
    ? path.resolve(raw)
    : path.resolve(workDirectory, raw)
  const relative = path.relative(workDirectory, absolute)
  if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) {
    return relative
  }
  return raw
}

function reasonKind(reason: unknown): string | undefined {
  if (!isRecord(reason)) return undefined
  return typeof reason.kind === 'string' ? reason.kind : undefined
}

function questionFromAskInput(input: unknown): string | undefined {
  if (!isRecord(input) || !Array.isArray(input.questions)) return undefined
  const questions = input.questions
    .map((item) => (isRecord(item) && typeof item.question === 'string' ? item.question.trim() : ''))
    .filter(Boolean)
  return questions.length > 0 ? questions.join('\n') : undefined
}

export class DshComputerBackend implements WorkerBackend {
  readonly name = 'computer-dsh' as const
  private readonly dshHome: string
  private readonly profile: string
  private readonly command: string
  private readonly commandArgs: string[]
  private readonly baseEnv: NodeJS.ProcessEnv
  private readonly killGraceMs: number
  private readonly workingRoot: string
  private readonly homeDirectory: string
  private readonly maxStdoutBytes: number
  private readonly reportGuidance: boolean

  constructor(options: DshComputerBackendOptions) {
    if (!options.dshHome?.trim()) throw new TypeError('dshHome must not be blank')
    this.dshHome = path.resolve(options.dshHome)
    this.profile = options.profile?.trim() || 'mylulu-computer'
    this.command = options.command?.trim() || 'dsh'
    this.commandArgs = options.commandArgs ?? []
    this.baseEnv = options.env ?? process.env
    this.homeDirectory = options.homeDirectory || this.baseEnv.HOME || os.homedir()
    this.workingRoot = path.resolve(options.workingRoot || this.homeDirectory)
    this.killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS
    this.maxStdoutBytes = options.maxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES
    this.reportGuidance = options.reportGuidance ?? false
    if (!Number.isFinite(this.killGraceMs) || this.killGraceMs < 0) {
      throw new RangeError('killGraceMs must be a non-negative finite number')
    }
    if (!Number.isFinite(this.maxStdoutBytes) || this.maxStdoutBytes <= 0) {
      throw new RangeError('maxStdoutBytes must be a positive finite number')
    }
  }

  private promptFor(instruction: string): string {
    if (!this.reportGuidance) return instruction
    return [
      instruction,
      '',
      '--- MyLuLu Computer Executor 报告约定（仅用于运行时状态判断，不改变用户任务要求）---',
      '在当前工作目录内自主完成用户任务，可使用文件/命令工具多步执行，最后用中文简洁汇报实际结果。',
      '如果必须等待用户补充信息才能继续，请在最终回答最后单独输出一行：MYLULU_REPORT {"state":"waiting","question":"需要用户回答的问题"}',
      '如果因权限、环境或外部条件被阻塞，请在最终回答最后单独输出一行：MYLULU_REPORT {"state":"blocked","summary":"阻塞原因"}',
      '如果任务正常完成，不需要输出 MYLULU_REPORT；不要编造文件、命令或测试结果。',
    ].join('\n')
  }

  async start(spec: WorkerSpec): Promise<WorkerHandle> {
    if (spec.accessMode !== 'computer' && spec.backend !== 'computer-dsh' && spec.backend !== 'computer') {
      throw new WorkerRunError(
        'access-mode',
        'DSH Computer Executor 只能以 computer accessMode 启动。',
      )
    }
    const workDirectory = await resolveComputerWorkDirectory(
      spec.workDirectory || spec.worktreePath || spec.projectPath,
      { workingRoot: this.workingRoot, homeDirectory: this.homeDirectory },
    )
    const initialSessionId = spec.workerSessionId?.trim() || undefined
    let currentSessionId = initialSessionId
    let activeProcess: WorkerProcess | undefined
    let stopRequested = false
    let finished = false
    const followUps: string[] = []

    const runTurn = async (prompt: string, expectedSessionId: string | undefined): Promise<TurnOutcome> => {
      if (stopRequested) throw new WorkerRunError('stopped', 'DSH Computer 任务已停止。')
      const env = sanitizedWorkerEnv(this.baseEnv)
      env.DSH_HOME = this.dshHome
      env.DSH_PROFILE = this.profile
      const args = [
        ...this.commandArgs,
        '--profile',
        this.profile,
        '--json',
      ]
      if (expectedSessionId) args.push('--session-id', expectedSessionId)
      args.push('-')
      let workerProcess: WorkerProcess
      try {
        workerProcess = new WorkerProcess({
          command: this.command,
          args,
          cwd: workDirectory,
          env,
          stdio: ['pipe', 'pipe', 'ignore'],
        })
      } catch {
        throw new WorkerRunError(
          'spawn',
          '无法启动本机 DSH Computer，请检查 dsh 安装与 mylulu-computer profile 配置。',
        )
      }
      activeProcess = workerProcess
      if (stopRequested) workerProcess.stop(this.killGraceMs)

      let stdoutBuffer = ''
      let protocolError = false
      let sawErrorEvent = false
      let sessionId: string | undefined
      let finalText: string | undefined
      let finalReason: unknown
      let finalReportRaw: unknown
      let finalSeen = false
      let sessionNotified = false
      let askQuestion: string | undefined
      let askFailed = false
      let askAnswered = false
      const pendingCalls = new Map<string, { tool: string; paths: string[]; ask: boolean }>()
      const turnChangedPaths: string[] = []
      const seenSession = (id: string): void => {
        sessionId = id
        if (sessionNotified) return
        sessionNotified = true
        try {
          const maybe = spec.onSessionId?.(id)
          if (maybe && typeof (maybe as Promise<void>).catch === 'function') {
            ;(maybe as Promise<void>).catch(() => undefined)
          }
        } catch {
          // Session persistence is best-effort; the final result still carries the ID.
        }
      }

      const consumeLine = (rawLine: string): void => {
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
        if (!line.trim()) return
        let event: unknown
        try {
          event = JSON.parse(line)
        } catch {
          protocolError = true
          return
        }
        if (!isRecord(event) || typeof event.type !== 'string') {
          protocolError = true
          return
        }
        switch (event.type) {
          case 'session': {
            const id = nonEmptyString(event.sessionId)
            if (!id) {
              protocolError = true
              return
            }
            if (sessionId !== undefined && sessionId !== id) {
              protocolError = true
              return
            }
            if (expectedSessionId && expectedSessionId !== id) {
              protocolError = true
              return
            }
            seenSession(id)
            return
          }
          case 'final': {
            const id = nonEmptyString(event.sessionId)
            if (!id || typeof event.text !== 'string') {
              protocolError = true
              return
            }
            if ((sessionId && sessionId !== id) || (expectedSessionId && expectedSessionId !== id)) {
              protocolError = true
              return
            }
            if (!sessionId) seenSession(id)
            finalSeen = true
            finalText = event.text
            finalReason = event.reason
            finalReportRaw = event.report
            return
          }
          case 'error':
            sawErrorEvent = true
            return
          case 'tool_call': {
            const callId = nonEmptyString(event.callId)
            const tool = typeof event.tool === 'string' ? event.tool : ''
            if (!callId || !tool) return
            const input = event.input
            pendingCalls.set(callId, {
              tool,
              paths: extractChangedPaths(tool, input),
              ask: tool === 'ask_user_question',
            })
            if (tool === 'ask_user_question') {
              const question = questionFromAskInput(input)
              if (question) askQuestion = question
            }
            return
          }
          case 'tool_result': {
            const callId = nonEmptyString(event.callId)
            if (!callId) return
            const call = pendingCalls.get(callId)
            if (!call) return
            if (call.ask) {
              if (event.status === 'completed') askAnswered = true
              else askFailed = true
            }
            if (event.status === 'completed') {
              for (const item of call.paths) {
                const normalized = normalizeChangedPath(workDirectory, item)
                if (!turnChangedPaths.includes(normalized)) turnChangedPaths.push(normalized)
              }
            }
            pendingCalls.delete(callId)
            return
          }
          default:
            return
        }
      }

      workerProcess.child.stdout?.setEncoding('utf8')
      workerProcess.child.stdout?.on('data', (chunk: string) => {
        if (protocolError) return
        stdoutBuffer += chunk
        if (Buffer.byteLength(stdoutBuffer, 'utf8') > this.maxStdoutBytes) {
          protocolError = true
          stdoutBuffer = ''
          return
        }
        let newline = stdoutBuffer.indexOf('\n')
        while (newline >= 0) {
          consumeLine(stdoutBuffer.slice(0, newline))
          stdoutBuffer = stdoutBuffer.slice(newline + 1)
          newline = stdoutBuffer.indexOf('\n')
        }
      })
      workerProcess.child.stdin?.on('error', () => {
        // A failing child can close stdin before the write finishes.
      })
      workerProcess.child.stdin?.end(this.promptFor(prompt), 'utf8')
      const exit = await workerProcess.wait()
      activeProcess = undefined
      if (stdoutBuffer.trim()) consumeLine(stdoutBuffer)
      stdoutBuffer = ''

      if (stopRequested) {
        throw new WorkerRunError('stopped', 'DSH Computer 任务已停止。')
      }
      if (exit.spawnError) {
        throw new WorkerRunError(
          'spawn',
          '无法启动本机 DSH Computer，请检查 dsh 安装与 mylulu-computer profile 配置。',
        )
      }
      if (protocolError) {
        throw new WorkerRunError('protocol', 'DSH Computer 返回了无法识别的响应。')
      }
      if (sawErrorEvent) {
        throw new WorkerRunError('error-event', 'DSH Computer 调用失败，请稍后重试。')
      }
      if (!sessionId) {
        throw new WorkerRunError('missing-session', 'DSH Computer 没有返回会话 ID。')
      }
      if (!finalSeen || finalText === undefined) {
        if (exit.code !== 0 || exit.signal !== null) {
          throw new WorkerRunError(
            'exit',
            exit.code !== null
              ? `DSH Computer 任务失败（退出码 ${exit.code}）。`
              : 'DSH Computer 任务异常结束。',
          )
        }
        throw new WorkerRunError('missing-final', 'DSH Computer 没有返回最终结果。')
      }
      const finalSession = sessionId
      const kind = reasonKind(finalReason)
      if (!kind) {
        throw new WorkerRunError('missing-reason', 'DSH Computer 没有返回终止状态。')
      }
      if (kind === 'completed' && exit.code !== 0) {
        throw new WorkerRunError(
          'exit',
          exit.code !== null
            ? `DSH Computer 任务失败（退出码 ${exit.code}）。`
            : 'DSH Computer 任务异常结束。',
        )
      }
      if (kind === 'error' || kind === 'max-tokens' || kind === 'interrupted' || kind === 'forked') {
        throw new WorkerRunError(
          'agent-error',
          kind === 'max-tokens'
            ? 'DSH Computer 达到输出上限，未能完成。'
            : 'DSH Computer 任务执行失败。',
        )
      }
      if (kind !== 'completed' && kind !== 'blocked' && kind !== 'aborted') {
        throw new WorkerRunError('protocol', 'DSH Computer 返回了未知的终止状态。')
      }
      if (kind === 'aborted' && stopRequested) {
        throw new WorkerRunError('stopped', 'DSH Computer 任务已停止。')
      }

      const extracted = extractReportMarker(finalText)
      const eventReport = parseReportMarker(finalReportRaw)
      const mergedMarker: ReportMarker = {
        ...(eventReport ?? {}),
        ...(extracted.marker ?? {}),
      }
      let state: WorkerReport['state'] =
        kind === 'blocked'
          ? 'blocked'
          : kind === 'aborted'
            ? 'dropped'
            : 'ready'
      if (mergedMarker.state) {
        state = mergedMarker.state === 'progress' ? 'ready' : mergedMarker.state
      } else if (askFailed && !askAnswered && state === 'ready') {
        state = 'waiting'
      }

      const cleanText = extracted.cleanText
      const markerPaths = (mergedMarker.changedPaths ?? []).map((item) =>
        normalizeChangedPath(workDirectory, item),
      )
      const changedPaths = [...turnChangedPaths]
      for (const item of markerPaths) {
        if (!changedPaths.includes(item)) changedPaths.push(item)
      }
      const question =
        mergedMarker.question ??
        (state === 'waiting' ? askQuestion ?? (cleanText || undefined) : askQuestion)
      const fallbackSummary =
        state === 'waiting'
          ? 'DSH Computer 需要用户补充信息。'
          : state === 'blocked'
            ? 'DSH Computer 任务被阻塞，需要人工处理。'
            : state === 'failed'
              ? 'DSH Computer 任务失败。'
              : state === 'dropped'
                ? 'DSH Computer 任务被中止。'
                : ''
      const summary = (mergedMarker.summary ?? cleanText) || fallbackSummary
      if (state === 'ready' && !cleanText && !mergedMarker.summary) {
        throw new WorkerRunError('empty-final', 'DSH Computer 返回了空结果。')
      }
      return {
        sessionId: finalSession,
        text: cleanText || summary,
        state,
        summary: summary || fallbackSummary,
        ...(question ? { question } : {}),
        ...(mergedMarker.tests ? { tests: mergedMarker.tests } : {}),
        changedPaths,
        ...(mergedMarker.commands ? { commands: mergedMarker.commands } : {}),
      }
    }

    const runLoop = async (): Promise<WorkerResult> => {
      let prompt = spec.instruction
      let first = true
      let lastTurn: TurnOutcome | undefined
      const changedPaths: string[] = []
      let commands: WorkerResult['commands']
      while (true) {
        if (stopRequested) throw new WorkerRunError('stopped', 'DSH Computer 任务已停止。')
        const turn = await runTurn(prompt, first ? initialSessionId : currentSessionId)
        first = false
        currentSessionId = turn.sessionId
        for (const item of turn.changedPaths) {
          if (!changedPaths.includes(item)) changedPaths.push(item)
        }
        if (turn.commands?.length) commands = [...(commands ?? []), ...turn.commands]
        lastTurn = turn
        if (followUps.length > 0 && !stopRequested) {
          prompt = followUps.shift() ?? prompt
          continue
        }
        break
      }
      if (!lastTurn) {
        throw new WorkerRunError('empty-final', 'DSH Computer 返回了空结果。')
      }
      const at = new Date().toISOString()
      const report: WorkerReport = {
        state: lastTurn.state,
        summary: lastTurn.summary,
        ...(lastTurn.question ? { question: lastTurn.question } : {}),
        ...(lastTurn.tests ? { tests: lastTurn.tests } : {}),
        ...(changedPaths.length > 0 ? { changedPaths } : {}),
        ...(commands?.length ? { commands } : {}),
        at,
      }
      return {
        result: lastTurn.text,
        workerSessionId: lastTurn.sessionId,
        workDirectory,
        ...(changedPaths.length > 0 ? { changedPaths } : {}),
        ...(commands?.length ? { commands } : {}),
        report,
      }
    }

    const killGraceMs = this.killGraceMs
    const done = runLoop().finally(() => {
      finished = true
    })
    // Wait() is the dispatcher's consumer; suppress an early unhandled
    // rejection if the process fails before wait() is attached.
    done.catch(() => undefined)

    return {
      async stop() {
        stopRequested = true
        activeProcess?.stop(killGraceMs)
      },
      async sendFollowUp(text: string) {
        if (stopRequested) throw new WorkerRunError('stopped', 'DSH Computer 任务已停止。')
        if (finished) {
          throw new WorkerRunError('completed', 'DSH Computer 当前回合已经结束。')
        }
        const trimmed = text.trim()
        if (!trimmed) throw new WorkerRunError('invalid-request', '补充要求不能为空。')
        followUps.push(trimmed)
      },
      isDone: () => finished,
      wait: () => done,
    }
  }
}
