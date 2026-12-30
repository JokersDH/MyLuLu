import { mkdir, readFile, rm } from 'node:fs/promises'
import path from 'node:path'

import { WorkerDispatcher } from './dispatcher.js'
import { WorkerProcess, sanitizedWorkerEnv } from './process.js'
import { TaskStore } from './store.js'
import {
  WorkerRunError,
  type WorkerBackend,
  type WorkerHandle,
  type WorkerManager,
  type WorkerRequest,
  type WorkerResult,
  type WorkerSpec,
  type WorkerTask,
} from './types.js'

export { WorkerError, WorkerRunError } from './types.js'
export type {
  WorkerBackend,
  WorkerHandle,
  WorkerManager,
  WorkerRequest,
  WorkerResult,
  WorkerSpec,
  WorkerStatus,
  WorkerTask,
} from './types.js'

const DEFAULT_KILL_GRACE_MS = 5_000

export interface CodexWorkerBackendOptions {
  resultRoot: string
  command?: string
  killGraceMs?: number
  env?: NodeJS.ProcessEnv
}

export class CodexWorkerBackend implements WorkerBackend {
  readonly name = 'codex' as const
  private readonly resultRoot: string
  private readonly command: string
  private readonly killGraceMs: number
  private readonly baseEnv: NodeJS.ProcessEnv

  constructor(options: CodexWorkerBackendOptions) {
    this.resultRoot = path.resolve(options.resultRoot)
    this.command = options.command?.trim() || 'codex'
    this.killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS
    this.baseEnv = options.env ?? process.env
    if (!Number.isFinite(this.killGraceMs) || this.killGraceMs < 0) {
      throw new RangeError('killGraceMs must be a non-negative finite number')
    }
  }

  async start(spec: WorkerSpec): Promise<WorkerHandle> {
    const outputPath = path.join(this.resultRoot, `${spec.taskId}.txt`)
    await mkdir(this.resultRoot, { recursive: true, mode: 0o700 })
    const args = [
      'exec',
      '--cd',
      spec.workDirectory || spec.worktreePath || spec.projectPath || '.',
      '--sandbox',
      'workspace-write',
      '--ephemeral',
      '--color',
      'never',
      '--output-last-message',
      outputPath,
      '-',
    ]

    let workerProcess: WorkerProcess
    try {
      workerProcess = new WorkerProcess({
        command: this.command,
        args,
        cwd: spec.workDirectory || spec.worktreePath || spec.projectPath || '.',
        env: sanitizedWorkerEnv(this.baseEnv),
        stdio: ['pipe', 'ignore', 'ignore'],
      })
    } catch {
      throw new WorkerRunError(
        'spawn',
        '无法启动本机 Codex，请检查安装与 CODEX_COMMAND 配置。',
      )
    }

    workerProcess.child.stdin?.on('error', () => {
      // A failing Codex process can close stdin early; close/error settles it.
    })
    workerProcess.child.stdin?.end(spec.instruction, 'utf8')
    const killGraceMs = this.killGraceMs

    return {
      ...(workerProcess.pid === undefined ? {} : { pid: workerProcess.pid }),
      async stop() {
        workerProcess.stop(killGraceMs)
      },
      async wait(): Promise<WorkerResult> {
        try {
          const exit = await workerProcess.wait()
          if (exit.spawnError) {
            throw new WorkerRunError(
              'spawn',
              '无法启动本机 Codex，请检查安装与 CODEX_COMMAND 配置。',
            )
          }
          if (exit.code !== 0 || exit.signal !== null) {
            throw new WorkerRunError(
              'exit',
              exit.code !== null
                ? `Codex 任务失败（退出码 ${exit.code}）。`
                : 'Codex 任务失败（进程异常结束）。',
            )
          }
          let result = ''
          try {
            result = (await readFile(outputPath, 'utf8')).trim()
          } catch {
            result = ''
          }
          return { result: result || 'Codex 已完成，但没有返回结果摘要。' }
        } finally {
          await rm(outputPath, { force: true }).catch(() => undefined)
        }
      },
    }
  }
}

export interface CodexWorkerOptions {
  taskStore: TaskStore
  worktreeRoot: string
  resultRoot?: string
  command?: string
  timeoutMs?: number
  killGraceMs?: number
  env?: NodeJS.ProcessEnv
  onComplete?: (task: WorkerTask) => Promise<void> | void
}

/** Backward-compatible wrapper used by existing Codex tests and callers. */
export class CodexWorkerManager implements WorkerManager {
  private readonly dispatcher: WorkerDispatcher

  constructor(options: CodexWorkerOptions) {
    const resultRoot =
      options.resultRoot ?? path.join(path.resolve(options.worktreeRoot), '.results')
    const backend = new CodexWorkerBackend({
      resultRoot,
      ...(options.command === undefined ? {} : { command: options.command }),
      ...(options.killGraceMs === undefined ? {} : { killGraceMs: options.killGraceMs }),
      ...(options.env === undefined ? {} : { env: options.env }),
    })
    this.dispatcher = new WorkerDispatcher({
      taskStore: options.taskStore,
      worktreeRoot: options.worktreeRoot,
      backends: [backend],
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.onComplete === undefined ? {} : { onComplete: options.onComplete }),
    })
  }

  initialize(): Promise<void> {
    return this.dispatcher.initialize()
  }

  start(request: WorkerRequest): Promise<WorkerTask> {
    return this.dispatcher.start(request)
  }

  list(chatId?: string, threadId?: string): Promise<WorkerTask[]> {
    return this.dispatcher.list(chatId, threadId)
  }

  get(id: string, chatId?: string, threadId?: string): Promise<WorkerTask | undefined> {
    return this.dispatcher.get(id, chatId, threadId)
  }

  stop(id: string, chatId?: string, threadId?: string): Promise<WorkerTask | undefined> {
    return this.dispatcher.stop(id, chatId, threadId)
  }

  waitForCompletion(
    id: string,
    chatId?: string,
    threadId?: string,
  ): Promise<WorkerTask | undefined> {
    return this.dispatcher.waitForCompletion(id, chatId, threadId)
  }

  get startNotificationManaged(): boolean {
    return this.dispatcher.startNotificationManaged
  }

  shutdown(): Promise<void> {
    return this.dispatcher.shutdown()
  }
}
