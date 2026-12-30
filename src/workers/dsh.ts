import path from 'node:path'

import { WorkerProcess, sanitizedWorkerEnv } from './process.js'
import {
  WorkerRunError,
  type WorkerBackend,
  type WorkerHandle,
  type WorkerResult,
  type WorkerSpec,
} from './types.js'

const DEFAULT_KILL_GRACE_MS = 5_000

export interface DshWorkerBackendOptions {
  dshHome: string
  profile?: string
  command?: string
  commandArgs?: string[]
  env?: NodeJS.ProcessEnv
  killGraceMs?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

export class DshWorkerBackend implements WorkerBackend {
  readonly name = 'dsh' as const
  private readonly dshHome: string
  private readonly profile: string
  private readonly command: string
  private readonly commandArgs: string[]
  private readonly baseEnv: NodeJS.ProcessEnv
  private readonly killGraceMs: number

  constructor(options: DshWorkerBackendOptions) {
    this.dshHome = path.resolve(options.dshHome)
    this.profile = options.profile?.trim() || 'mylulu-worker'
    this.command = options.command?.trim() || 'dsh'
    this.commandArgs = options.commandArgs ?? []
    this.baseEnv = options.env ?? process.env
    this.killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS
    if (!Number.isFinite(this.killGraceMs) || this.killGraceMs < 0) {
      throw new RangeError('killGraceMs must be a non-negative finite number')
    }
  }

  async start(spec: WorkerSpec): Promise<WorkerHandle> {
    const env = sanitizedWorkerEnv(this.baseEnv)
    env.DSH_HOME = this.dshHome
    env.DSH_PROFILE = this.profile
    const args = [
      ...this.commandArgs,
      '--profile',
      this.profile,
      '--json',
    ]
    if (spec.workerSessionId) args.push('--session-id', spec.workerSessionId)
    args.push('-')

    let workerProcess: WorkerProcess
    try {
      workerProcess = new WorkerProcess({
        command: this.command,
        args,
        cwd: spec.workDirectory || spec.worktreePath || spec.projectPath || '.',
        env,
        stdio: ['pipe', 'pipe', 'ignore'],
      })
    } catch {
      throw new WorkerRunError(
        'spawn',
        '无法启动本机 DSH Worker，请检查安装与 mylulu-worker 配置。',
      )
    }

    let stdoutBuffer = ''
    let workerSessionId: string | undefined
    let finalText: string | undefined
    let sawErrorEvent = false
    let protocolError = false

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
        case 'session':
          if (
            typeof event.sessionId !== 'string' ||
            !event.sessionId.trim() ||
            (workerSessionId !== undefined && workerSessionId !== event.sessionId)
          ) {
            protocolError = true
          } else {
            workerSessionId = event.sessionId
          }
          break
        case 'final':
          if (typeof event.text !== 'string') protocolError = true
          else finalText = event.text
          break
        case 'error':
          sawErrorEvent = true
          break
        default:
          break
      }
    }

    workerProcess.child.stdout?.setEncoding('utf8')
    workerProcess.child.stdout?.on('data', (chunk: string) => {
      stdoutBuffer += chunk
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
    workerProcess.child.stdin?.end(spec.instruction, 'utf8')
    const killGraceMs = this.killGraceMs

    return {
      ...(workerProcess.pid === undefined ? {} : { pid: workerProcess.pid }),
      async stop() {
        workerProcess.stop(killGraceMs)
      },
      async wait(): Promise<WorkerResult> {
        const exit = await workerProcess.wait()
        if (stdoutBuffer.trim()) consumeLine(stdoutBuffer)
        stdoutBuffer = ''

        if (exit.spawnError) {
          throw new WorkerRunError(
            'spawn',
            '无法启动本机 DSH Worker，请检查安装与 mylulu-worker 配置。',
          )
        }
        if (protocolError) {
          throw new WorkerRunError('protocol', 'DSH Worker 返回了无法识别的响应。')
        }
        if (sawErrorEvent) {
          throw new WorkerRunError('error-event', 'DSH Worker 调用失败，请稍后重试。')
        }
        if (exit.code !== 0 || exit.signal !== null) {
          throw new WorkerRunError(
            'exit',
            exit.code !== null
              ? `DSH Worker 任务失败（退出码 ${exit.code}）。`
              : 'DSH Worker 任务失败（进程异常结束）。',
          )
        }
        if (workerSessionId === undefined) {
          throw new WorkerRunError('missing-session', 'DSH Worker 没有返回会话 ID。')
        }
        if (finalText === undefined) {
          throw new WorkerRunError('missing-final', 'DSH Worker 没有返回最终结果。')
        }
        if (!finalText.trim()) {
          throw new WorkerRunError('empty-final', 'DSH Worker 返回了空结果。')
        }
        return { result: finalText, workerSessionId }
      },
    }
  }
}
