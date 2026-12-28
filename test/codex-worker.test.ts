import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import {
  chmod,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { CodexWorkerManager, WorkerError } from '../src/workers/codex.js'
import { TaskStore } from '../src/workers/store.js'

const execFileAsync = promisify(execFile)

async function withTemp(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mylulu-codex-worker-'))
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
  await git(repo, ['config', 'user.email', 'worker-test@example.invalid'])
  await git(repo, ['config', 'user.name', 'Worker Test'])
  await git(repo, ['config', 'commit.gpgsign', 'false'])
  await writeFile(path.join(repo, 'README.md'), 'base version\n', 'utf8')
  await git(repo, ['add', 'README.md'])
  await git(repo, ['commit', '-m', 'initial'])
  return repo
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

async function createFakeCodex(directory: string): Promise<string> {
  const script = fileURLToPath(new URL('./fixtures/fake-codex.js', import.meta.url))
  const wrapper = path.join(directory, 'fake-codex')
  await writeFile(
    wrapper,
    `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(script)} "$@"\n`,
    'utf8',
  )
  await chmod(wrapper, 0o755)
  return wrapper
}

function fakeEnv(
  scenario: string,
  reportPath: string,
): NodeJS.ProcessEnv {
  return {
    ...process.env,
    FAKE_CODEX_SCENARIO: scenario,
    FAKE_CODEX_REPORT: reportPath,
    FEISHU_APP_SECRET: 'fake-feishu-secret-must-not-leak',
    LARK_TOKEN: 'fake-lark-token-must-not-leak',
    DSH_SESSION_ID: 'inherited-host-session',
    ORCA_BACKGROUND_LAUNCH: '0',
  }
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
  throw new Error('timed out waiting for worker state')
}

async function readReport(reportPath: string): Promise<Record<string, unknown> | undefined> {
  try {
    return JSON.parse(await readFile(reportPath, 'utf8')) as Record<string, unknown>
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

test('Codex runs in an isolated git worktree, stores the result, and survives a manager restart', { timeout: 15_000 }, async () => {
  await withTemp(async (directory) => {
    const repo = await createRepo(directory)
    const botHome = path.join(directory, 'bot-home')
    const worktreeRoot = path.join(botHome, 'worktrees')
    const resultRoot = path.join(botHome, 'worker-results')
    const tasksFile = path.join(botHome, 'tasks.json')
    const reportPath = path.join(directory, 'fake-codex-report.json')
    const command = await createFakeCodex(directory)
    const manager = new CodexWorkerManager({
      taskStore: new TaskStore(tasksFile),
      worktreeRoot,
      resultRoot,
      command,
      timeoutMs: 5_000,
      killGraceMs: 200,
      env: fakeEnv('success', reportPath),
    })
    try {
      await manager.initialize()
      const created = await manager.start({
        chatId: 'oc_one',
        projectPath: repo,
        instruction: '修复测试并总结结果',
      })
      assert.match(created.id, /^task-/)
      assert.equal(created.projectPath, await realpath(repo))
      assert.ok(created.worktreePath.startsWith(`${worktreeRoot}${path.sep}`))

      const completed = await waitFor(async () => {
        const current = await manager.get(created.id, 'oc_one')
        return current?.status === 'completed' ? current : undefined
      })
      assert.equal(completed.result, '完成：修复测试并总结结果')
      assert.equal(completed.error, undefined)
      assert.ok(completed.startedAt)
      assert.ok(completed.finishedAt)

      assert.equal(
        await readFile(path.join(completed.worktreePath, 'worker-output.txt'), 'utf8'),
        'edited by fake codex',
      )
      await assert.rejects(
        () => readFile(path.join(repo, 'worker-output.txt'), 'utf8'),
        /ENOENT/,
      )
      assert.equal((await git(repo, ['status', '--porcelain'])).stdout, '')
      assert.equal(await manager.get(created.id, 'oc_two'), undefined)

      const report = await readReport(reportPath)
      assert.ok(report)
      assert.equal(report.cwd, await realpath(completed.worktreePath))
      assert.equal(report.input, '修复测试并总结结果')
      assert.deepEqual(report.leakedEnvKeys, [])
      assert.equal(report.orcaBackgroundLaunch, '1')
      assert.equal(report.dshSessionId, null)
      const argv = report.argv as string[]
      assert.equal(argv[0], 'exec')
      assert.equal(argv[argv.indexOf('--sandbox') + 1], 'workspace-write')
      assert.equal(argv.includes('--ask-for-approval'), false)
      assert.ok(argv.includes('--ephemeral'))
      assert.equal(argv.at(-1), '-')

      assert.equal((await stat(tasksFile)).mode & 0o777, 0o600)
      assert.deepEqual(await readdir(resultRoot), [])
      assert.deepEqual(
        (await readdir(botHome)).filter((name) => name.endsWith('.tmp')),
        [],
      )

      const restarted = new CodexWorkerManager({
        taskStore: new TaskStore(tasksFile),
        worktreeRoot,
        resultRoot,
        command,
        timeoutMs: 5_000,
        killGraceMs: 200,
        env: fakeEnv('success', reportPath),
      })
      await restarted.initialize()
      const loaded = await restarted.get(created.id, 'oc_one')
      assert.equal(loaded?.status, 'completed')
      assert.equal(loaded?.result, '完成：修复测试并总结结果')
      assert.equal(loaded?.worktreePath, created.worktreePath)
    } finally {
      await manager.shutdown()
    }
  })
})

test('rejects a non-Git project path without creating a task', async () => {
  await withTemp(async (directory) => {
    const manager = new CodexWorkerManager({
      taskStore: new TaskStore(path.join(directory, 'tasks.json')),
      worktreeRoot: path.join(directory, 'worktrees'),
      command: 'codex',
    })
    try {
      await manager.initialize()
      await assert.rejects(
        () =>
          manager.start({
            chatId: 'oc_one',
            projectPath: path.join(directory, 'missing-project'),
            instruction: '不会启动',
          }),
        (error: unknown) => {
          assert.ok(error instanceof WorkerError)
          assert.equal(error.kind, 'project')
          assert.match(error.message, /Git 仓库/)
          assert.doesNotMatch(error.message, /不会启动/)
          return true
        },
      )
      assert.deepEqual(await manager.list(), [])
    } finally {
      await manager.shutdown()
    }
  })
})

test('stop cancels a running Codex process tree, persists stopped, and rejects cross-chat access', { timeout: 15_000 }, async () => {
  await withTemp(async (directory) => {
    const repo = await createRepo(directory)
    const botHome = path.join(directory, 'bot-home')
    const tasksFile = path.join(botHome, 'tasks.json')
    const reportPath = path.join(directory, 'fake-codex-report.json')
    const command = await createFakeCodex(directory)
    const manager = new CodexWorkerManager({
      taskStore: new TaskStore(tasksFile),
      worktreeRoot: path.join(botHome, 'worktrees'),
      resultRoot: path.join(botHome, 'worker-results'),
      command,
      timeoutMs: 10_000,
      killGraceMs: 100,
      env: fakeEnv('ignore-term', reportPath),
    })
    try {
      await manager.initialize()
      const created = await manager.start({
        chatId: 'oc_one',
        projectPath: repo,
        instruction: '运行后等待停止',
      })
      const report = await waitFor(() => readReport(reportPath))
      const pid = report.pid as number

      assert.equal(await manager.stop(created.id, 'oc_two'), undefined)
      assert.equal((await manager.get(created.id, 'oc_one'))?.status, 'running')

      const stopped = await manager.stop(created.id, 'oc_one')
      assert.equal(stopped?.status, 'stopped')
      assert.ok(stopped?.finishedAt)
      await waitForProcessExit(pid)

      const final = await manager.get(created.id, 'oc_one')
      assert.equal(final?.status, 'stopped')
      assert.equal(final?.result, undefined)

      const reloaded = new TaskStore(tasksFile)
      await reloaded.initialize()
      assert.equal((await reloaded.get(created.id))?.status, 'stopped')
    } finally {
      await manager.shutdown()
    }
  })
})

test('timeout terminates a Codex process that ignores SIGTERM and records failure', { timeout: 15_000 }, async () => {
  await withTemp(async (directory) => {
    const repo = await createRepo(directory)
    const botHome = path.join(directory, 'bot-home')
    const reportPath = path.join(directory, 'fake-codex-report.json')
    const command = await createFakeCodex(directory)
    const manager = new CodexWorkerManager({
      taskStore: new TaskStore(path.join(botHome, 'tasks.json')),
      worktreeRoot: path.join(botHome, 'worktrees'),
      resultRoot: path.join(botHome, 'worker-results'),
      command,
      timeoutMs: 150,
      killGraceMs: 100,
      env: fakeEnv('ignore-term', reportPath),
    })
    try {
      await manager.initialize()
      const created = await manager.start({
        chatId: 'oc_one',
        projectPath: repo,
        instruction: '超时测试',
      })
      const failed = await waitFor(async () => {
        const current = await manager.get(created.id)
        return current?.status === 'failed' ? current : undefined
      })
      assert.match(failed.error ?? '', /超时/)
      assert.equal(failed.result, undefined)
      const report = await readReport(reportPath)
      if (report) await waitForProcessExit(report.pid as number)
    } finally {
      await manager.shutdown()
    }
  })
})

test('a nonzero Codex exit fails safely without persisting stderr contents', { timeout: 15_000 }, async () => {
  await withTemp(async (directory) => {
    const repo = await createRepo(directory)
    const botHome = path.join(directory, 'bot-home')
    const tasksFile = path.join(botHome, 'tasks.json')
    const reportPath = path.join(directory, 'fake-codex-report.json')
    const command = await createFakeCodex(directory)
    const manager = new CodexWorkerManager({
      taskStore: new TaskStore(tasksFile),
      worktreeRoot: path.join(botHome, 'worktrees'),
      resultRoot: path.join(botHome, 'worker-results'),
      command,
      timeoutMs: 5_000,
      killGraceMs: 200,
      env: fakeEnv('fail', reportPath),
    })
    try {
      await manager.initialize()
      const created = await manager.start({
        chatId: 'oc_one',
        projectPath: repo,
        instruction: '失败测试',
      })
      const failed = await waitFor(async () => {
        const current = await manager.get(created.id)
        return current?.status === 'failed' ? current : undefined
      })
      assert.equal(failed.error, 'Codex 任务失败（退出码 7）。')
      assert.doesNotMatch(await readFile(tasksFile, 'utf8'), /sensitive-codex-stderr/)
    } finally {
      await manager.shutdown()
    }
  })
})

test('a missing Codex executable is recorded as a safe startup failure', { timeout: 15_000 }, async () => {
  await withTemp(async (directory) => {
    const repo = await createRepo(directory)
    const manager = new CodexWorkerManager({
      taskStore: new TaskStore(path.join(directory, 'tasks.json')),
      worktreeRoot: path.join(directory, 'worktrees'),
      resultRoot: path.join(directory, 'worker-results'),
      command: path.join(directory, 'missing-codex-executable'),
      timeoutMs: 5_000,
      killGraceMs: 200,
    })
    try {
      await manager.initialize()
      const created = await manager.start({
        chatId: 'oc_one',
        projectPath: repo,
        instruction: '启动失败测试',
      })
      const failed = await waitFor(async () => {
        const current = await manager.get(created.id)
        return current?.status === 'failed' ? current : undefined
      })
      assert.match(failed.error ?? '', /无法启动本机 Codex/)
      assert.doesNotMatch(failed.error ?? '', new RegExp(directory))
    } finally {
      await manager.shutdown()
    }
  })
})

test('shutdown stops active Codex tasks and waits for them, and a completed task may omit a result file', { timeout: 15_000 }, async () => {
  await withTemp(async (directory) => {
    const repo = await createRepo(directory)
    const botHome = path.join(directory, 'bot-home')
    const tasksFile = path.join(botHome, 'tasks.json')
    const command = await createFakeCodex(directory)
    const noResultReport = path.join(directory, 'no-result-report.json')
    const noResultManager = new CodexWorkerManager({
      taskStore: new TaskStore(tasksFile),
      worktreeRoot: path.join(botHome, 'worktrees'),
      resultRoot: path.join(botHome, 'worker-results'),
      command,
      timeoutMs: 5_000,
      killGraceMs: 100,
      env: fakeEnv('no-result', noResultReport),
    })
    try {
      await noResultManager.initialize()
      const created = await noResultManager.start({
        chatId: 'oc_one',
        projectPath: repo,
        instruction: '没有摘要',
      })
      const completed = await waitFor(async () => {
        const current = await noResultManager.get(created.id)
        return current?.status === 'completed' ? current : undefined
      })
      assert.equal(completed.result, 'Codex 已完成，但没有返回结果摘要。')
    } finally {
      await noResultManager.shutdown()
    }

    const reportPath = path.join(directory, 'shutdown-report.json')
    const manager = new CodexWorkerManager({
      taskStore: new TaskStore(tasksFile),
      worktreeRoot: path.join(botHome, 'worktrees'),
      resultRoot: path.join(botHome, 'worker-results'),
      command,
      timeoutMs: 10_000,
      killGraceMs: 100,
      env: fakeEnv('hang', reportPath),
    })
    try {
      await manager.initialize()
      const created = await manager.start({
        chatId: 'oc_one',
        projectPath: repo,
        instruction: '关闭时停止',
      })
      const report = await waitFor(() => readReport(reportPath))
      const shutdown = manager.shutdown()
      await shutdown
      await waitForProcessExit(report.pid as number)
      const final = await manager.get(created.id)
      assert.equal(final?.status, 'stopped')
    } finally {
      await manager.shutdown()
    }
  })
})
