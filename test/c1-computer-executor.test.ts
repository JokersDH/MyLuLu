import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import {
  access,
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

import { loadComputerSettings } from '../src/config.js'
import { MemoryStore } from '../src/memory/store.js'
import { ConversationContextStore } from '../src/runtime/conversation-context.js'
import { conversationKey } from '../src/runtime/scope.js'
import { ScheduleStore } from '../src/schedules/store.js'
import { Scheduler } from '../src/schedules/scheduler.js'
import { ToolActionLedger } from '../src/tools/action-ledger.js'
import { CoordinatorToolRuntime } from '../src/tools/runtime.js'
import {
  ComputerBackend,
  operationsFromInstruction,
  resolveComputerWorkDirectory,
} from '../src/workers/computer.js'
import { WorkerDispatcher } from '../src/workers/dispatcher.js'
import { TaskStore } from '../src/workers/store.js'
import {
  WorkerError,
  type WorkerBackend,
  type WorkerResult,
  type WorkerSpec,
  type WorkerTask,
  type WorkerRequest,
} from '../src/workers/types.js'

const execFileAsync = promisify(execFile)

async function withTemp(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mylulu-computer-'))
  try {
    await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function initRepo(repo: string): Promise<void> {
  await mkdir(repo, { recursive: true })
  await execFileAsync('git', ['-C', repo, 'init'])
  await execFileAsync('git', ['-C', repo, 'config', 'user.email', 'computer-test@example.invalid'])
  await execFileAsync('git', ['-C', repo, 'config', 'user.name', 'Computer Test'])
  await execFileAsync('git', ['-C', repo, 'config', 'commit.gpgsign', 'false'])
  await writeFile(path.join(repo, 'README.md'), 'base\n', 'utf8')
  await execFileAsync('git', ['-C', repo, 'add', 'README.md'])
  await execFileAsync('git', ['-C', repo, 'commit', '-m', 'initial'])
}

async function waitFor<T>(
  read: () => Promise<T | undefined>,
  timeoutMs = 8_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await read()
    if (value !== undefined) return value
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
  }
  throw new Error('timed out waiting for Computer Executor state')
}

async function waitForExit(pid: number, timeoutMs = 5_000): Promise<void> {
  await waitFor(async () => {
    try {
      process.kill(pid, 0)
      return undefined
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ESRCH' ? true : undefined
    }
  }, timeoutMs)
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target)
    return true
  } catch {
    return false
  }
}

test('Computer paths support non-Git directories, spaces, ~/ and Desktop-style names while rejecting escapes and missing paths', async () => {
  await withTemp(async (directory) => {
    const root = path.join(directory, 'home')
    const spaced = path.join(root, 'Desktop', 'My Notes')
    const outside = path.join(directory, 'outside')
    await mkdir(spaced, { recursive: true })
    await mkdir(outside, { recursive: true })
    await symlink(outside, path.join(root, 'Desktop', 'escape-link'))
    await writeFile(path.join(root, 'plain-file.txt'), 'x', 'utf8')

    assert.equal(
      await resolveComputerWorkDirectory('Desktop/My Notes', {
        workingRoot: root,
        homeDirectory: root,
      }),
      await realpath(spaced),
    )
    assert.equal(
      await resolveComputerWorkDirectory('~/Desktop/My Notes', {
        workingRoot: root,
        homeDirectory: root,
      }),
      await realpath(spaced),
    )
    // An explicitly authorized absolute path is allowed outside the default root.
    assert.equal(
      await resolveComputerWorkDirectory(outside, {
        workingRoot: root,
        homeDirectory: root,
      }),
      await realpath(outside),
    )

    await assert.rejects(
      () =>
        resolveComputerWorkDirectory('Desktop/missing', {
          workingRoot: root,
          homeDirectory: root,
        }),
      (error: unknown) => {
        assert.ok(error instanceof WorkerError)
        assert.match(error.message, /不存在/)
        return true
      },
    )
    await assert.rejects(
      () =>
        resolveComputerWorkDirectory('../outside', {
          workingRoot: root,
          homeDirectory: root,
        }),
      /超出允许范围/,
    )
    await assert.rejects(
      () =>
        resolveComputerWorkDirectory('Desktop/escape-link', {
          workingRoot: root,
          homeDirectory: root,
        }),
      /超出允许范围/,
    )
    await assert.rejects(
      () =>
        resolveComputerWorkDirectory('plain-file.txt', {
          workingRoot: root,
          homeDirectory: root,
        }),
      /不是目录/,
    )
  })
})

test('Computer Executor lists, reads, writes and runs a harmless local command in a non-Git directory with spaces', { timeout: 15_000 }, async () => {
  await withTemp(async (directory) => {
    const root = path.join(directory, 'home')
    const workDirectory = path.join(root, 'Desktop', 'My Notes')
    await mkdir(workDirectory, { recursive: true })
    await writeFile(path.join(workDirectory, 'hello.txt'), 'old\n', 'utf8')
    const backend = new ComputerBackend({ workingRoot: root, killGraceMs: 200 })
    const dispatcher = new WorkerDispatcher({
      taskStore: new TaskStore(path.join(directory, 'bot-home', 'tasks.json')),
      worktreeRoot: path.join(directory, 'bot-home', 'worktrees'),
      backends: [backend],
      timeoutMs: 10_000,
      computerWorkingRoot: root,
      computerAccessMode: 'enabled',
      progressDelayMs: 0,
    })
    try {
      await dispatcher.initialize()
      const created = await dispatcher.start({
        chatId: 'oc_private',
        projectPath: '',
        workDirectory: 'Desktop/My Notes',
        accessMode: 'computer',
        backend: 'computer',
        instruction: '列出目录、更新文件并运行本地命令',
        operations: [
          { op: 'list', path: '.' },
          { op: 'read', path: 'hello.txt' },
          { op: 'write', path: 'hello.txt', content: 'COMPUTER_OK\n' },
          { op: 'write', path: 'new-file.txt', content: 'NEW_FILE_OK\n' },
          { op: 'read', path: 'hello.txt' },
          {
            op: 'command',
            command: process.execPath,
            args: ['-e', 'console.log("CMD_OK")'],
          },
        ],
      })
      assert.equal(created.backend, 'computer')
      assert.equal(created.accessMode, 'computer')
      assert.equal(created.workDirectory, await realpath(workDirectory))
      assert.equal(created.ticketId, created.id)
      assert.equal(created.assignments?.length, 1)
      assert.equal(created.mandate?.scope, `computer:${await realpath(workDirectory)}`)
      const completed = await waitFor(async () => {
        const task = await dispatcher.get(created.id, 'oc_private')
        return task?.status === 'completed' ? task : undefined
      })
      assert.equal(completed.result?.includes(`工作目录：${await realpath(workDirectory)}`), true)
      assert.match(completed.result ?? '', /hello\.txt/)
      assert.match(completed.result ?? '', /COMPUTER_OK/)
      assert.match(completed.result ?? '', /CMD_OK/)
      assert.match(completed.result ?? '', /修改摘要/)
      assert.match(completed.result ?? '', /命令测试结果/)
      assert.deepEqual(completed.changedPaths?.sort(), ['hello.txt', 'new-file.txt'])
      assert.equal(completed.assignments?.[0]?.status, 'ended')
      assert.equal(completed.assignments?.[0]?.executor, 'computer')
      assert.equal(completed.lastReport?.state, 'ready')
      assert.equal(completed.lastReport?.changedPaths?.includes('hello.txt'), true)
      assert.equal(completed.lastReport?.commands?.[0]?.exitCode, 0)
      assert.equal(await readFile(path.join(workDirectory, 'hello.txt'), 'utf8'), 'COMPUTER_OK\n')
      assert.equal(await readFile(path.join(workDirectory, 'new-file.txt'), 'utf8'), 'NEW_FILE_OK\n')
      assert.equal(
        await pathExists(path.join(directory, 'bot-home', 'worktrees', created.id)),
        false,
      )
    } finally {
      await dispatcher.shutdown()
    }
  })
})

test('Computer mode works directly in a Git directory without creating a worktree', { timeout: 15_000 }, async () => {
  await withTemp(async (directory) => {
    const repo = path.join(directory, 'repo')
    await initRepo(repo)
    const dispatcher = new WorkerDispatcher({
      taskStore: new TaskStore(path.join(directory, 'tasks.json')),
      worktreeRoot: path.join(directory, 'worktrees'),
      backends: [new ComputerBackend({ workingRoot: directory })],
      timeoutMs: 10_000,
      progressDelayMs: 0,
    })
    try {
      await dispatcher.initialize()
      const created = await dispatcher.start({
        chatId: 'oc_private',
        projectPath: repo,
        accessMode: 'computer',
        backend: 'computer',
        instruction: '在仓库目录内创建文件',
        operations: [{ op: 'write', path: 'direct.txt', content: 'DIRECT_OK\n' }],
      })
      const completed = await waitFor(async () => {
        const task = await dispatcher.get(created.id, 'oc_private')
        return task?.status === 'completed' ? task : undefined
      })
      assert.equal(completed.workDirectory, await realpath(repo))
      assert.equal(await readFile(path.join(repo, 'direct.txt'), 'utf8'), 'DIRECT_OK\n')
      assert.match((await execFileAsync('git', ['-C', repo, 'status', '--porcelain'])).stdout, /direct\.txt/)
      assert.equal(await pathExists(path.join(directory, 'worktrees', created.id)), false)
    } finally {
      await dispatcher.shutdown()
    }
  })
})

test('Workspace mode still creates an isolated worktree and does not touch the main checkout', { timeout: 15_000 }, async () => {
  await withTemp(async (directory) => {
    const repo = path.join(directory, 'repo')
    await initRepo(repo)
    const specs: WorkerSpec[] = []
    const backend: WorkerBackend = {
      name: 'codex',
      async start(spec): Promise<{ wait(): Promise<WorkerResult>; stop(): void }> {
        specs.push(spec)
        return { stop() {}, async wait() { return { result: 'WORKSPACE_OK' } } }
      },
    }
    const dispatcher = new WorkerDispatcher({
      taskStore: new TaskStore(path.join(directory, 'tasks.json')),
      worktreeRoot: path.join(directory, 'worktrees'),
      backends: [backend],
      timeoutMs: 10_000,
      progressDelayMs: 0,
    })
    try {
      await dispatcher.initialize()
      const created = await dispatcher.start({
        chatId: 'oc_private',
        projectPath: repo,
        instruction: '隔离执行',
      })
      const completed = await waitFor(async () => {
        const task = await dispatcher.get(created.id, 'oc_private')
        return task?.status === 'completed' ? task : undefined
      })
      assert.equal(completed.accessMode, 'workspace')
      assert.equal(specs[0]?.accessMode, 'workspace')
      assert.equal(specs[0]?.workDirectory, completed.worktreePath)
      assert.notEqual(completed.worktreePath, repo)
      assert.equal(await pathExists(path.join(completed.worktreePath, 'README.md')), true)
      assert.equal((await execFileAsync('git', ['-C', repo, 'status', '--porcelain'])).stdout, '')
    } finally {
      await dispatcher.shutdown()
    }
  })
})

test('stopping a Computer task terminates the whole command process group and records a dropped report', { timeout: 15_000 }, async () => {
  await withTemp(async (directory) => {
    const workDirectory = path.join(directory, 'work')
    await mkdir(workDirectory)
    const dispatcher = new WorkerDispatcher({
      taskStore: new TaskStore(path.join(directory, 'tasks.json')),
      worktreeRoot: path.join(directory, 'worktrees'),
      backends: [new ComputerBackend({ workingRoot: directory, killGraceMs: 100 })],
      timeoutMs: 10_000,
      progressDelayMs: 0,
    })
    try {
      await dispatcher.initialize()
      const created = await dispatcher.start({
        chatId: 'oc_private',
        projectPath: '',
        workDirectory,
        accessMode: 'computer',
        backend: 'computer',
        instruction: '启动一个长命令',
        operations: [
          {
            op: 'command',
            command: process.execPath,
            args: [
              '-e',
              'require("node:fs").writeFileSync("pid.txt", String(process.pid)); setInterval(()=>{}, 1000)',
            ],
          },
        ],
      })
      const pidText = await waitFor(async () => {
        try {
          return await readFile(path.join(workDirectory, 'pid.txt'), 'utf8')
        } catch {
          return undefined
        }
      })
      const pid = Number(pidText)
      assert.ok(Number.isInteger(pid) && pid > 0)
      const stopped = await dispatcher.stop(created.id, 'oc_private')
      assert.equal(stopped?.status, 'stopped')
      await waitForExit(pid)
      const final = await waitFor(async () => {
        const task = await dispatcher.get(created.id, 'oc_private')
        return task?.lastReport ? task : undefined
      })
      assert.equal(final.status, 'stopped')
      assert.equal(final.stopReason, '用户请求停止')
      assert.equal(final.lastReport?.state, 'dropped')
      assert.equal(final.assignments?.[0]?.status, 'ended')
    } finally {
      await dispatcher.shutdown()
    }
  })
})

test('Computer timeout kills a process that ignores SIGTERM and marks the Ticket failed', { timeout: 15_000 }, async () => {
  await withTemp(async (directory) => {
    const workDirectory = path.join(directory, 'work')
    await mkdir(workDirectory)
    const dispatcher = new WorkerDispatcher({
      taskStore: new TaskStore(path.join(directory, 'tasks.json')),
      worktreeRoot: path.join(directory, 'worktrees'),
      backends: [new ComputerBackend({ workingRoot: directory, killGraceMs: 100 })],
      timeoutMs: 1_000,
      progressDelayMs: 0,
    })
    try {
      await dispatcher.initialize()
      const created = await dispatcher.start({
        chatId: 'oc_private',
        projectPath: '',
        workDirectory,
        accessMode: 'computer',
        backend: 'computer',
        instruction: '超时测试',
        operations: [
          {
            op: 'command',
            command: process.execPath,
            args: [
              '-e',
              'process.on("SIGTERM",()=>{}); require("node:fs").writeFileSync("pid-timeout.txt", String(process.pid)); setInterval(()=>{}, 1000)',
            ],
          },
        ],
      })
      const pid = Number(
        await waitFor(async () => {
          try {
            return await readFile(path.join(workDirectory, 'pid-timeout.txt'), 'utf8')
          } catch {
            return undefined
          }
        }),
      )
      const failed = await waitFor(async () => {
        const task = await dispatcher.get(created.id, 'oc_private')
        return task?.status === 'failed' ? task : undefined
      })
      assert.match(failed.error ?? '', /超时/)
      assert.equal(failed.lastReport?.state, 'failed')
      await waitForExit(pid)
    } finally {
      await dispatcher.shutdown()
    }
  })
})

test('Computer operations reject path traversal, shell interpreters and missing directories', { timeout: 15_000 }, async () => {
  await withTemp(async (directory) => {
    const workDirectory = path.join(directory, 'work')
    await mkdir(workDirectory)
    const dispatcher = new WorkerDispatcher({
      taskStore: new TaskStore(path.join(directory, 'tasks.json')),
      worktreeRoot: path.join(directory, 'worktrees'),
      backends: [new ComputerBackend({ workingRoot: directory })],
      timeoutMs: 5_000,
      progressDelayMs: 0,
    })
    try {
      await dispatcher.initialize()
      await assert.rejects(
        () =>
          dispatcher.start({
            chatId: 'oc_private',
            projectPath: '',
            workDirectory: path.join(directory, 'missing'),
            accessMode: 'computer',
            backend: 'computer',
            instruction: '不存在的目录',
            operations: [{ op: 'list', path: '.' }],
          }),
        /不存在/,
      )
      const escape = await dispatcher.start({
        chatId: 'oc_private',
        projectPath: '',
        workDirectory,
        accessMode: 'computer',
        backend: 'computer',
        instruction: '越界写文件',
        operations: [{ op: 'write', path: '../escape.txt', content: 'bad' }],
      })
      const escapedResult = await waitFor(async () => {
        const task = await dispatcher.get(escape.id, 'oc_private')
        return task?.status === 'failed' ? task : undefined
      })
      assert.match(escapedResult.error ?? '', /超出/)
      assert.equal(await pathExists(path.join(directory, 'escape.txt')), false)

      const shell = await dispatcher.start({
        chatId: 'oc_private',
        projectPath: '',
        workDirectory,
        accessMode: 'computer',
        backend: 'computer',
        instruction: '运行 shell',
        operations: [{ op: 'command', command: 'sh', args: ['-c', 'echo bad'] }],
      })
      const shellResult = await waitFor(async () => {
        const task = await dispatcher.get(shell.id, 'oc_private')
        return task?.status === 'failed' ? task : undefined
      })
      assert.match(shellResult.error ?? '', /shell|不允许/)

      const natural = operationsFromInstruction(
        '在目录中创建一个文本文件，写入 COMPUTER_OK，然后读取并汇报内容',
      )
      assert.equal(natural[0]?.op, 'write')
      if (natural[0]?.op === 'write') assert.equal(natural[0].content, 'COMPUTER_OK')
      assert.equal(natural[1]?.op, 'read')
    } finally {
      await dispatcher.shutdown()
    }
  })
})

test('natural-language worker_start routes a user-selected computer directory to the Computer backend', async () => {
  await withTemp(async (directory) => {
    const root = path.join(directory, 'home')
    const desktop = path.join(root, 'Desktop')
    await mkdir(desktop, { recursive: true })
    const starts: WorkerRequest[] = []
    let next = 0
    const task = (request: WorkerRequest): WorkerTask => {
      const id = `task-${++next}`
      return {
        id,
        ticketId: id,
        chatId: request.chatId,
        projectPath: request.workDirectory ?? request.projectPath,
        worktreePath: request.workDirectory ?? '/tmp/worktree',
        workDirectory: request.workDirectory ?? request.projectPath,
        ...(request.accessMode ? { accessMode: request.accessMode } : {}),
        instruction: request.instruction,
        backend: request.backend ?? 'codex',
        status: 'running',
        createdAt: new Date().toISOString(),
        ...(request.sourceMessageId ? { sourceMessageId: request.sourceMessageId } : {}),
      }
    }
    const workers = {
      async start(request: WorkerRequest): Promise<WorkerTask> {
        starts.push(request)
        return task(request)
      },
      async list() { return starts.map((request) => task(request)) },
      async get() { return undefined },
      async stop() { return undefined },
    }
    const context = new ConversationContextStore(path.join(directory, 'contexts.json'))
    const memory = new MemoryStore(directory)
    await memory.initialize()
    const scheduler = new Scheduler({
      store: new ScheduleStore(path.join(directory, 'schedules.json')),
      executor: async () => ({ status: 'completed', alreadySent: false }),
    })
    const runtime = new CoordinatorToolRuntime({
      workers,
      schedules: scheduler,
      memory,
      timezone: 'Asia/Shanghai',
      context,
      ledger: new ToolActionLedger(path.join(directory, 'ledger.json')),
      computerWorkingRoot: root,
      computerAccessMode: 'enabled',
    })
    await runtime.start()
    const turn = runtime.beginTurn(
      {
        chatId: 'oc_private',
        chatType: 'p2p',
        sourceMessageId: 'om_computer',
      },
      '列出 Desktop 下的目录，只读，不修改文件。',
    )
    try {
      const response = await fetch(turn.env.MYLULU_TOOL_URL ?? '', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${turn.env.MYLULU_TOOL_TOKEN}`,
        },
        body: JSON.stringify({
          tool: 'worker_start',
          args: {
            accessMode: 'computer',
            workDirectory: 'Desktop',
            instruction: '列出 Desktop 下的目录，只读',
            operations: [{ op: 'list', path: '.' }],
          },
          callId: 'call_computer',
        }),
      })
      const result = (await response.json()) as Record<string, unknown>
      assert.equal(result.ok, true, JSON.stringify(result))
      assert.equal(starts.length, 1)
      assert.equal(starts[0]?.backend, 'computer')
      assert.equal(starts[0]?.accessMode, 'computer')
      assert.equal(starts[0]?.workDirectory, await realpath(desktop))
      assert.deepEqual(starts[0]?.operations, [{ op: 'list', path: '.' }])
      assert.equal((await context.get(conversationKey(turnScope()))).lastTaskId, 'task-1')
      const settings = loadComputerSettings(
        {
          COMPUTER_ACCESS_MODE: 'enabled',
          COMPUTER_WORKING_ROOT: '~/work-root',
        },
        '/Users/example',
      )
      assert.deepEqual(
        {
          accessMode: settings.accessMode,
          workingRoot: settings.workingRoot,
          dshHome: settings.dshHome,
          profile: settings.profile,
        },
        {
          accessMode: 'enabled',
          workingRoot: '/Users/example/work-root',
          dshHome: '/Users/example/.dsh/mylulu-computer',
          profile: 'mylulu-computer',
        },
      )
    } finally {
      turn.close()
      await runtime.close()
      scheduler.stop()
      await scheduler.waitForIdle()
    }
  })
})

test('Computer accepts absolute operation paths through macOS symlink aliases and a follow-up supplement reads logs without repeating the original write', { timeout: 15_000 }, async () => {
  await withTemp(async (directory) => {
    const workDirectory = path.join(directory, 'Desktop', 'log-task')
    await mkdir(workDirectory, { recursive: true })
    await writeFile(path.join(workDirectory, 'app.log'), 'REAL_LOG_LINE\n', 'utf8')
    const dispatcher = new WorkerDispatcher({
      taskStore: new TaskStore(path.join(directory, 'tasks.json')),
      worktreeRoot: path.join(directory, 'worktrees'),
      backends: [new ComputerBackend({ workingRoot: directory })],
      timeoutMs: 10_000,
      progressDelayMs: 0,
    })
    try {
      await dispatcher.initialize()
      // Use the raw (possibly /var) absolute path while the Ticket records the
      // real (/private/var) working directory.
      const absolute = path.join(workDirectory, 'one.txt')
      const created = await dispatcher.start({
        chatId: 'oc_private',
        projectPath: '',
        workDirectory,
        accessMode: 'computer',
        backend: 'computer',
        instruction: '写入一个文件',
        operations: [
          { op: 'write', path: absolute, content: 'ONE_OK\n' },
          { op: 'read', path: absolute },
        ],
      })
      const first = await waitFor(async () => {
        const task = await dispatcher.get(created.id, 'oc_private')
        return task?.status === 'completed' || task?.status === 'failed' ? task : undefined
      })
      assert.equal(first.status, 'completed', first.error)
      assert.equal(await readFile(path.join(workDirectory, 'one.txt'), 'utf8'), 'ONE_OK\n')

      const retried = await dispatcher.retryTicket(created.id, {
        chatId: 'oc_private',
        instruction: '继续刚才的任务，并补充检查日志。',
      })
      assert.ok(retried)
      assert.equal(retried.assignments?.length, 2)
      const second = await waitFor(async () => {
        const task = await dispatcher.get(created.id, 'oc_private')
        return task?.status === 'completed' && task.assignments?.length === 2
          ? task
          : undefined
      })
      assert.match(second.result ?? '', /REAL_LOG_LINE/)
      assert.equal(second.executionInstruction, '继续刚才的任务，并补充检查日志。')
      assert.equal(await readFile(path.join(workDirectory, 'one.txt'), 'utf8'), 'ONE_OK\n')
    } finally {
      await dispatcher.shutdown()
    }
  })
})

function turnScope(): {
  chatId: string
  chatType: 'p2p'
  sourceMessageId: string
} {
  return { chatId: 'oc_private', chatType: 'p2p', sourceMessageId: 'om_computer' }
}
