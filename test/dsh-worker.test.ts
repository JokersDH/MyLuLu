import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { WorkerError } from '../src/workers/codex.js'
import { DshWorkerBackend } from '../src/workers/dsh.js'
import { WorkerDispatcher } from '../src/workers/dispatcher.js'
import { TaskStore } from '../src/workers/store.js'

const execFileAsync = promisify(execFile)
const fixture = fileURLToPath(new URL('./fixtures/fake-dsh.js', import.meta.url))

interface Report {
  pid: number
  cwd: string
  argv: string[]
  input: string
  leakedEnvKeys: string[]
  dshHome: string | undefined
  dshProfile: string | undefined
  inheritedHarnessSession: string | null
  inheritedProfileDir: string | null
}

async function withTemp(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mylulu-dsh-worker-'))
  try {
    await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function git(cwd: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync('git', ['-C', cwd, ...args], {
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    maxBuffer: 1024 * 1024,
  })
}

async function createRepo(directory: string): Promise<string> {
  const repo = path.join(directory, 'repo')
  await mkdir(repo)
  await git(repo, ['init'])
  await git(repo, ['config', 'user.email', 'dsh-worker-test@example.invalid'])
  await git(repo, ['config', 'user.name', 'DSH Worker Test'])
  await git(repo, ['config', 'commit.gpgsign', 'false'])
  await writeFile(path.join(repo, 'README.md'), 'base\n', 'utf8')
  await git(repo, ['add', 'README.md'])
  await git(repo, ['commit', '-m', 'initial'])
  return repo
}

function fakeEnv(scenario: string, reportPath: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    FAKE_DSH_SCENARIO: scenario,
    FAKE_DSH_REPORT: reportPath,
    FEISHU_APP_SECRET: 'fake-feishu-secret-must-not-leak',
    LARK_APP_SECRET: 'fake-lark-secret-must-not-leak',
    DSH_SESSION_ID: 'inherited-session',
    DSH_PROFILE_DIR: '/inherited/profile',
    ORCA_BACKGROUND_LAUNCH: '0',
  }
}

function makeDispatcher(
  directory: string,
  scenario: string,
  options: { timeoutMs?: number; killGraceMs?: number } = {},
) {
  const botHome = path.join(directory, 'bot-home')
  const dshHome = path.join(directory, 'dsh-worker-home')
  const reportPath = path.join(directory, 'dsh-worker-report.json')
  const env = fakeEnv(scenario, reportPath)
  const backend = new DshWorkerBackend({
    dshHome,
    profile: 'mylulu-worker',
    command: process.execPath,
    commandArgs: [fixture],
    env,
    killGraceMs: options.killGraceMs ?? 200,
  })
  const taskStore = new TaskStore(path.join(botHome, 'tasks.json'))
  const dispatcher = new WorkerDispatcher({
    taskStore,
    worktreeRoot: path.join(botHome, 'worktrees'),
    backends: [backend],
    timeoutMs: options.timeoutMs ?? 5_000,
    env,
  })
  return { dispatcher, taskStore, reportPath, dshHome }
}

async function waitFor<T>(
  read: () => Promise<T | undefined>,
  timeoutMs = 5_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await read()
    if (value !== undefined) return value
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
  }
  throw new Error('timed out waiting for DSH worker state')
}

async function readReport(file: string): Promise<Report | undefined> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as Report
  } catch {
    return undefined
  }
}

async function waitForProcessExit(pid: number, timeoutMs = 3_000): Promise<void> {
  await waitFor(async () => {
    try {
      process.kill(pid, 0)
      return undefined
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ESRCH' ? true : undefined
    }
  }, timeoutMs)
}

test('DSH Worker runs in its own worktree and profile, returns a session ID, and persists its task', { timeout: 15_000 }, async () => {
  await withTemp(async (directory) => {
    const repo = await createRepo(directory)
    const { dispatcher, taskStore, reportPath, dshHome } = makeDispatcher(
      directory,
      'worker-write',
    )
    try {
      await dispatcher.initialize()
      const created = await dispatcher.start({
        chatId: 'oc_one',
        projectPath: repo,
        instruction: '创建文本文件并运行本地测试',
        backend: 'dsh',
      })
      assert.equal(created.backend, 'dsh')
      const completed = await waitFor(async () => {
        const task = await dispatcher.get(created.id, 'oc_one')
        return task?.status === 'completed' ? task : undefined
      })
      assert.equal(completed.result, '完成：创建文本文件并运行本地测试')
      assert.equal(completed.workerSessionId, 'session-fake-1')
      assert.equal(completed.error, undefined)

      assert.equal(
        await readFile(path.join(completed.worktreePath, 'dsh-worker-output.txt'), 'utf8'),
        'DSH_WORKER_OK\n',
      )
      await assert.rejects(
        () => readFile(path.join(repo, 'dsh-worker-output.txt'), 'utf8'),
        /ENOENT/,
      )
      assert.equal((await git(repo, ['status', '--porcelain'])).stdout, '')

      const report = await readReport(reportPath)
      assert.ok(report)
      assert.equal(report.cwd, await realpath(completed.worktreePath))
      assert.deepEqual(report.argv, ['--profile', 'mylulu-worker', '--json', '-'])
      assert.equal(report.input, '创建文本文件并运行本地测试')
      assert.deepEqual(report.leakedEnvKeys, [])
      assert.equal(report.dshHome, dshHome)
      assert.equal(report.dshProfile, 'mylulu-worker')
      assert.equal(report.inheritedHarnessSession, null)
      assert.equal(report.inheritedProfileDir, null)

      const reloaded = new TaskStore(path.join(directory, 'bot-home', 'tasks.json'))
      await reloaded.initialize()
      const persisted = await reloaded.get(created.id)
      assert.equal(persisted?.backend, 'dsh')
      assert.equal(persisted?.workerSessionId, 'session-fake-1')
      assert.equal(persisted?.status, 'completed')
      assert.equal(persisted?.result, completed.result)

      await assert.rejects(
        () =>
          dispatcher.start({
            chatId: 'oc_one',
            projectPath: repo,
            instruction: '未配置后端',
            backend: 'codex',
          }),
        (error: unknown) => {
          assert.ok(error instanceof WorkerError)
          assert.equal(error.kind, 'invalid-request')
          assert.match(error.message, /未配置 Worker 后端/)
          return true
        },
      )
    } finally {
      await dispatcher.shutdown()
    }
  })
})

test('DSH Worker failures use safe protocol messages and never persist raw error events', { timeout: 15_000 }, async () => {
  await withTemp(async (directory) => {
    const repo = await createRepo(directory)
    const { dispatcher } = makeDispatcher(directory, 'error-event')
    try {
      await dispatcher.initialize()
      const created = await dispatcher.start({
        chatId: 'oc_one',
        projectPath: repo,
        instruction: '失败测试',
        backend: 'dsh',
      })
      const failed = await waitFor(async () => {
        const task = await dispatcher.get(created.id)
        return task?.status === 'failed' ? task : undefined
      })
      assert.equal(failed.error, 'DSH Worker 调用失败，请稍后重试。')
      assert.equal(failed.workerSessionId, undefined)
      assert.doesNotMatch(
        await readFile(path.join(directory, 'bot-home', 'tasks.json'), 'utf8'),
        /sensitive-error-detail/,
      )
    } finally {
      await dispatcher.shutdown()
    }
  })
})

test('DSH Worker stop and timeout terminate a process that ignores SIGTERM', { timeout: 15_000 }, async () => {
  await withTemp(async (directory) => {
    const repo = await createRepo(directory)
    const stoppedCase = makeDispatcher(directory, 'timeout', {
      timeoutMs: 10_000,
      killGraceMs: 100,
    })
    try {
      await stoppedCase.dispatcher.initialize()
      const created = await stoppedCase.dispatcher.start({
        chatId: 'oc_one',
        projectPath: repo,
        instruction: '停止测试',
        backend: 'dsh',
      })
      const report = await waitFor(() => readReport(stoppedCase.reportPath))
      const stopped = await stoppedCase.dispatcher.stop(created.id, 'oc_one')
      assert.equal(stopped?.status, 'stopped')
      await waitForProcessExit(report.pid)
      assert.equal((await stoppedCase.dispatcher.get(created.id))?.status, 'stopped')
    } finally {
      await stoppedCase.dispatcher.shutdown()
    }

    const timeoutDirectory = await mkdtemp(path.join(directory, 'timeout-'))
    try {
      const timedOut = makeDispatcher(timeoutDirectory, 'timeout', {
        timeoutMs: 150,
        killGraceMs: 100,
      })
      try {
        await timedOut.dispatcher.initialize()
        const created = await timedOut.dispatcher.start({
          chatId: 'oc_one',
          projectPath: repo,
          instruction: '超时测试',
          backend: 'dsh',
        })
        const failed = await waitFor(async () => {
          const task = await timedOut.dispatcher.get(created.id)
          return task?.status === 'failed' ? task : undefined
        })
        assert.match(failed.error ?? '', /超时/)
        const report = await readReport(timedOut.reportPath)
        if (report) await waitForProcessExit(report.pid)
      } finally {
        await timedOut.dispatcher.shutdown()
      }
    } finally {
      await rm(timeoutDirectory, { recursive: true, force: true })
    }
  })
})
