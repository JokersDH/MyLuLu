import { spawn, type ChildProcess, type StdioOptions } from 'node:child_process'

export interface WorkerProcessOptions {
  command: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  stdio?: StdioOptions
}

export interface WorkerProcessExit {
  code: number | null
  signal: NodeJS.Signals | null
  spawnError: boolean
}

export function sanitizedWorkerEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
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
  env.ORCA_BACKGROUND_LAUNCH = '1'
  return env
}

export class WorkerProcess {
  readonly child: ChildProcess
  readonly pid: number | undefined
  private exitResult: WorkerProcessExit | undefined
  private readonly exitPromise: Promise<WorkerProcessExit>
  private stopRequested = false
  private killTimer: NodeJS.Timeout | undefined

  constructor(options: WorkerProcessOptions) {
    this.child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      detached: process.platform !== 'win32',
      stdio: options.stdio ?? ['pipe', 'pipe', 'pipe'],
    })
    this.pid = this.child.pid
    this.exitPromise = new Promise<WorkerProcessExit>((resolve) => {
      let settled = false
      const finish = (result: WorkerProcessExit): void => {
        if (settled) return
        settled = true
        this.exitResult = result
        if (this.killTimer) clearTimeout(this.killTimer)
        resolve(result)
      }
      this.child.once('error', () => {
        finish({ code: null, signal: null, spawnError: true })
      })
      this.child.once('close', (code, signal) => {
        finish({
          code: code ?? null,
          signal: signal ?? null,
          spawnError: false,
        })
      })
    })
  }

  wait(): Promise<WorkerProcessExit> {
    return this.exitPromise
  }

  stop(graceMs: number): void {
    if (this.stopRequested || this.exitResult) return
    this.stopRequested = true
    this.signal('SIGTERM')
    this.killTimer = setTimeout(() => {
      if (!this.exitResult) this.signal('SIGKILL')
    }, graceMs)
    this.killTimer.unref?.()
  }

  private signal(signal: NodeJS.Signals): void {
    const pid = this.pid
    if (!pid) return
    if (process.platform !== 'win32') {
      try {
        process.kill(-pid, signal)
        return
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') return
      }
    }
    try {
      this.child.kill(signal)
    } catch {
      // The process exit handler settles the result.
    }
  }
}
