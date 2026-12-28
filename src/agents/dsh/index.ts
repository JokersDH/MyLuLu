import { spawn } from 'node:child_process'
import path from 'node:path'

export interface DshAskResult {
  text: string
  sessionId: string
}

export interface DshAskCallOptions {
  workingDirectory?: string
  env?: NodeJS.ProcessEnv
}

export type Ask = (
  text: string,
  sessionId?: string,
  callOptions?: DshAskCallOptions,
) => Promise<DshAskResult>

export type DshErrorKind =
  | 'timeout'
  | 'spawn'
  | 'protocol'
  | 'error-event'
  | 'exit'
  | 'missing-session'
  | 'session-mismatch'
  | 'missing-final'
  | 'empty-final'

const ERROR_MESSAGES: Record<DshErrorKind, string> = {
  timeout: 'DSH 调用超时，请重试。',
  spawn: '无法启动本机 DSH，请检查安装和专用配置。',
  protocol: 'DSH 返回了无法识别的响应。',
  'error-event': 'DSH 调用失败，请稍后重试。',
  exit: 'DSH 调用失败，请稍后重试。',
  'missing-session': 'DSH 没有返回会话 ID。',
  'session-mismatch': 'DSH 返回的会话 ID 与当前聊天不一致。',
  'missing-final': 'DSH 没有返回最终回答。',
  'empty-final': 'DSH 返回了空回答。',
}

export class DshError extends Error {
  readonly kind: DshErrorKind
  readonly exitCode: number | undefined
  readonly code: string | undefined

  constructor(
    kind: DshErrorKind,
    details: { exitCode?: number | undefined; code?: string | undefined } = {},
  ) {
    super(ERROR_MESSAGES[kind])
    this.name = 'DshError'
    this.kind = kind
    this.exitCode = details.exitCode
    this.code = details.code
  }
}

export interface DshAgentOptions {
  dshHome: string
  workingDirectory: string
  command?: string
  commandArgs?: string[]
  profile?: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  killGraceMs?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function childEnvironment(
  base: NodeJS.ProcessEnv,
  dshHome: string,
  profile: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base }
  for (const key of Object.keys(env)) {
    if (
      key.startsWith('FEISHU_') ||
      key.startsWith('LARK_') ||
      key === 'DSH_SESSION_ID' ||
      key === 'DSH_PROFILE_DIR' ||
      key === 'DSH_WEB_URL'
    ) {
      delete env[key]
    }
  }
  env.DSH_HOME = dshHome
  env.DSH_PROFILE = profile
  return env
}

export function createDshAsk(options: DshAgentOptions): Ask {
  const command = options.command ?? 'dsh'
  const commandArgs = options.commandArgs ?? []
  const profile = options.profile ?? 'mylulu-bot'
  const dshHome = path.resolve(options.dshHome)
  const workingDirectory = path.resolve(options.workingDirectory)
  const baseEnv = options.env ?? process.env
  const timeoutMs = options.timeoutMs ?? 120_000
  const killGraceMs = options.killGraceMs ?? 1_000

  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError('timeoutMs must be a positive finite number')
  }
  if (!Number.isFinite(killGraceMs) || killGraceMs < 0) {
    throw new RangeError('killGraceMs must be a non-negative finite number')
  }

  return async (text, sessionId, callOptions) => {
    const args = [...commandArgs, '--profile', profile, '--json']
    if (sessionId !== undefined) args.push('--session-id', sessionId)
    args.push('-')
    const callWorkingDirectory = callOptions?.workingDirectory
      ? path.resolve(callOptions.workingDirectory)
      : workingDirectory
    const env = childEnvironment(baseEnv, dshHome, profile)
    for (const [key, value] of Object.entries(callOptions?.env ?? {})) {
      if (value === undefined) continue
      if (key.startsWith('DSH_') || key.startsWith('FEISHU_') || key.startsWith('LARK_')) {
        continue
      }
      env[key] = value
    }
    env.DSH_HOME = dshHome
    env.DSH_PROFILE = profile

    return await new Promise<DshAskResult>((resolve, reject) => {
      const child = spawn(command, args, {
        cwd: callWorkingDirectory,
        env,
        shell: false,
        stdio: 'pipe',
      })

      let stdoutBuffer = ''
      let stderrText = ''
      let returnedSessionId: string | undefined
      let finalText: string | undefined
      let sawErrorEvent = false
      let protocolError = false
      let timedOut = false
      let settled = false
      let timeoutTimer: NodeJS.Timeout | undefined
      let killTimer: NodeJS.Timeout | undefined

      const cleanup = (): void => {
        if (timeoutTimer) clearTimeout(timeoutTimer)
        if (killTimer) clearTimeout(killTimer)
      }

      const settleError = (error: DshError): void => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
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
          case 'session':
            if (
              typeof event.sessionId !== 'string' ||
              !event.sessionId.trim() ||
              (returnedSessionId !== undefined && returnedSessionId !== event.sessionId)
            ) {
              protocolError = true
            } else {
              returnedSessionId = event.sessionId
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

      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk: string) => {
        stdoutBuffer += chunk
        let newline = stdoutBuffer.indexOf('\n')
        while (newline >= 0) {
          consumeLine(stdoutBuffer.slice(0, newline))
          stdoutBuffer = stdoutBuffer.slice(newline + 1)
          newline = stdoutBuffer.indexOf('\n')
        }
      })
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (chunk: string) => {
        const remaining = 8192 - stderrText.length
        if (remaining > 0) stderrText += chunk.slice(0, remaining)
      })
      child.stdin.on('error', () => {
        // A failing child can close stdin before the write finishes. The close/error
        // handlers below determine the result without surfacing an unhandled error.
      })

      child.on('error', () => {
        if (!timedOut) settleError(new DshError('spawn'))
      })

      child.on('close', (exitCode, signal) => {
        if (settled) return
        if (stdoutBuffer.trim()) consumeLine(stdoutBuffer)
        stdoutBuffer = ''

        if (timedOut) {
          settleError(new DshError('timeout'))
          return
        }
        if (protocolError) {
          settleError(new DshError('protocol', { exitCode: exitCode ?? undefined }))
          return
        }
        if (sawErrorEvent) {
          settleError(new DshError('error-event', { exitCode: exitCode ?? undefined }))
          return
        }
        if (exitCode !== 0 || signal !== null) {
          const code = /^dsh:\s+([A-Z][A-Z0-9_]*):/m.exec(stderrText)?.[1]
          settleError(
            new DshError('exit', {
              ...(exitCode === null ? {} : { exitCode }),
              ...(code ? { code } : {}),
            }),
          )
          return
        }
        if (returnedSessionId === undefined) {
          settleError(new DshError('missing-session'))
          return
        }
        if (sessionId !== undefined && returnedSessionId !== sessionId) {
          settleError(new DshError('session-mismatch'))
          return
        }
        if (finalText === undefined) {
          settleError(new DshError('missing-final'))
          return
        }
        if (!finalText.trim()) {
          settleError(new DshError('empty-final'))
          return
        }

        settled = true
        cleanup()
        resolve({ text: finalText, sessionId: returnedSessionId })
      })

      timeoutTimer = setTimeout(() => {
        timedOut = true
        try {
          child.kill('SIGTERM')
        } catch {
          // close will settle the promise
        }
        killTimer = setTimeout(() => {
          if (!settled) {
            try {
              child.kill('SIGKILL')
            } catch {
              // close will settle the promise
            }
          }
        }, killGraceMs)
      }, timeoutMs)

      child.stdin.end(text, 'utf8')
    })
  }
}
