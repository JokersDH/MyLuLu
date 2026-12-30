import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { ConversationContextStore } from '../src/runtime/conversation-context.js'
import { TicketSubscriptionRouter } from '../src/tickets/router.js'
import { ComputerBackend } from '../src/workers/computer.js'
import { DshComputerBackend } from '../src/workers/dsh-computer.js'
import { WorkerDispatcher } from '../src/workers/dispatcher.js'
import { TaskStore } from '../src/workers/store.js'
import type {
  WorkerBackend,
  WorkerSpec,
  WorkerTask,
} from '../src/workers/types.js'

const fixture = fileURLToPath(new URL('./fixtures/fake-dsh-computer.js', import.meta.url))
const SESSION_ID = 'session-fake-computer-1'
const COMPLEX_INSTRUCTION =
  '检查当前目录的日志和测试：先读取 app.log，运行 node check.cjs；如果测试通过，再创建 summary.txt，最后汇报结果。'

interface FakeReport {
  pid: number
  cwd: string
  argv: string[]
  input: string
  profileArg: string | null
  sessionIdArg: string | null
  jsonFlag: boolean
  stdinMarker: boolean
  dshHome: string | undefined
  dshProfile: string | undefined
  leakedEnvKeys: string[]
}

async function withTemp(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mylulu-dsh-computer-'))
  try {
    await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function makeWorkDir(directory: string): Promise<string> {
  const workDirectory = path.join(directory, 'Desktop', 'COMPUTER DSH TEST')
  await mkdir(workDirectory, { recursive: true })
  await writeFile(path.join(workDirectory, 'app.log'), 'FAKE_LOG_LINE\n', 'utf8')
  return await realpath(workDirectory)
}

async function readReports(file: string): Promise<FakeReport[]> {
  try {
    const text = await readFile(file, 'utf8')
    return text
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as FakeReport)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

async function waitFor<T>(
  read: () => Promise<T | undefined>,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await read()
    if (value !== undefined) return value
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
  }
  throw new Error('timed out waiting for DSH Computer state')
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
    await readFile(target)
    return true
  } catch {
    return false
  }
}

function fakeBackend(
  directory: string,
  scenario: string,
  options: {
    dshHome?: string
    profile?: string
    env?: Record<string, string>
    killGraceMs?: number
    reportGuidance?: boolean
  } = {},
): {
  backend: DshComputerBackend
  reportPath: string
  pidFile: string
  dshHome: string
} {
  const reportPath = path.join(directory, 'fake-dsh-computer-report.jsonl')
  const pidFile = path.join(directory, 'fake-dsh-computer-pids.json')
  const dshHome = options.dshHome ?? path.join(directory, 'dsh-computer-home')
  const env = {
    ...process.env,
    ORCA_BACKGROUND_LAUNCH: '0',
    FEISHU_APP_SECRET: 'fake-feishu-secret-must-not-leak',
    LARK_APP_SECRET: 'fake-lark-secret-must-not-leak',
    DSH_SESSION_ID: 'inherited-session',
    DSH_PROFILE_DIR: '/inherited/profile',
    DSH_WEB_URL: 'http://inherited.invalid',
    FAKE_DSH_COMPUTER_SCENARIO: scenario,
    FAKE_DSH_COMPUTER_REPORT: reportPath,
    FAKE_DSH_COMPUTER_PID_FILE: pidFile,
    FAKE_DSH_COMPUTER_SESSION_ID: SESSION_ID,
    ...options.env,
  }
  const backend = new DshComputerBackend({
    dshHome,
    profile: options.profile ?? 'mylulu-computer',
    command: process.execPath,
    commandArgs: [fixture],
    env,
    killGraceMs: options.killGraceMs ?? 150,
    ...(options.reportGuidance === undefined
      ? {}
      : { reportGuidance: options.reportGuidance }),
  })
  return { backend, reportPath, pidFile, dshHome }
}

function makeDispatcher(
  directory: string,
  worktreeRoot: string,
  backends: WorkerBackend[],
  options: { timeoutMs?: number; computerWorkingRoot?: string } = {},
): WorkerDispatcher {
  return new WorkerDispatcher({
    taskStore: new TaskStore(path.join(directory, 'tasks.json')),
    worktreeRoot,
    backends,
    timeoutMs: options.timeoutMs ?? 10_000,
    progressDelayMs: 0,
    computerWorkingRoot: options.computerWorkingRoot ?? directory,
    computerAccessMode: 'enabled',
  })
}

test('DSH Computer uses its own DSH_HOME/profile, Ticket cwd, stdin and emits an independent session and ready Report', { timeout: 15_000 }, async () => {
  await withTemp(async (directory) => {
    const workDirectory = await makeWorkDir(directory)
    const dshHome = path.join(directory, 'dsh-home-custom')
    const fake = fakeBackend(directory, 'ready', { dshHome })
    const ops = new ComputerBackend({ workingRoot: directory, killGraceMs: 100 })
    const dispatcher = makeDispatcher(directory, path.join(directory, 'worktrees'), [
      ops,
      fake.backend,
    ])
    try {
      await dispatcher.initialize()
      // Simple structured operations stay on the low-risk ComputerBackend.
      const simple = await dispatcher.start({
        chatId: 'oc_private',
        projectPath: '',
        workDirectory,
        accessMode: 'computer',
        instruction: '列出当前目录',
        operations: [{ op: 'list', path: '.' }],
      })
      assert.equal(simple.backend, 'computer')
      assert.equal(simple.computerMode, 'ops')
      const simpleDone = await waitFor(async () => {
        const task = await dispatcher.get(simple.id, 'oc_private')
        return task?.status === 'completed' ? task : undefined
      })
      assert.match(simpleDone.result ?? '', /app\.log/)
      assert.deepEqual(await readReports(fake.reportPath), [])

      // Complex natural-language task auto-selects DSH Computer.
      const complex = await dispatcher.start({
        chatId: 'oc_private',
        projectPath: '',
        workDirectory,
        accessMode: 'computer',
        instruction: COMPLEX_INSTRUCTION,
      })
      assert.equal(complex.backend, 'computer-dsh')
      assert.equal(complex.computerMode, 'dsh')
      assert.equal(complex.accessMode, 'computer')
      assert.equal(complex.workDirectory, workDirectory)
      const done = await waitFor(async () => {
        const task = await dispatcher.get(complex.id, 'oc_private')
        return task?.status === 'completed' ? task : undefined
      })
      assert.equal(done.workerSessionId, SESSION_ID)
      assert.equal(done.assignments?.length, 1)
      assert.equal(done.assignments?.[0]?.executor, 'computer-dsh')
      assert.equal(done.assignments?.[0]?.sessionId, SESSION_ID)
      assert.equal(done.assignments?.[0]?.status, 'ended')
      assert.equal(done.reports?.[0]?.state, 'ready')
      assert.equal(done.lastReport?.state, 'ready')
      assert.deepEqual(done.changedPaths?.sort(), ['computer-dsh-ok.txt', 'summary.txt'])
      assert.equal(done.result, `FAKE_READY:${COMPLEX_INSTRUCTION}`)
      assert.equal(done.subscription?.active, false)
      assert.equal(
        await pathExists(path.join(directory, 'worktrees', complex.id)),
        false,
      )

      const reports = await readReports(fake.reportPath)
      assert.equal(reports.length, 1)
      const report = reports[0]
      assert.ok(report)
      assert.equal(report.cwd, workDirectory)
      assert.equal(report.profileArg, 'mylulu-computer')
      assert.deepEqual(report.argv, ['--profile', 'mylulu-computer', '--json', '-'])
      assert.equal(report.jsonFlag, true)
      assert.equal(report.stdinMarker, true)
      assert.equal(report.sessionIdArg, null)
      assert.equal(report.input, COMPLEX_INSTRUCTION)
      assert.equal(report.dshHome, dshHome)
      assert.equal(report.dshProfile, 'mylulu-computer')
      assert.deepEqual(report.leakedEnvKeys, [])

      // Explicit mode overrides are respected.
      const explicitDsh = await dispatcher.start({
        chatId: 'oc_private',
        projectPath: '',
        workDirectory,
        accessMode: 'computer',
        backend: 'computer',
        computerMode: 'dsh',
        instruction: '只回复 DONE',
      })
      assert.equal(explicitDsh.backend, 'computer-dsh')
      assert.equal(explicitDsh.computerMode, 'dsh')
      await waitFor(async () => {
        const task = await dispatcher.get(explicitDsh.id, 'oc_private')
        return task?.status === 'completed' ? task : undefined
      })
      assert.equal((await readReports(fake.reportPath)).length, 2)

      const explicitOps = await dispatcher.start({
        chatId: 'oc_private',
        projectPath: '',
        workDirectory,
        accessMode: 'computer',
        backend: 'computer',
        computerMode: 'ops',
        instruction: COMPLEX_INSTRUCTION,
        operations: [{ op: 'list', path: '.' }],
      })
      assert.equal(explicitOps.backend, 'computer')
      assert.equal(explicitOps.computerMode, 'ops')
      await waitFor(async () => {
        const task = await dispatcher.get(explicitOps.id, 'oc_private')
        return task?.status === 'completed' ? task : undefined
      })
      assert.equal((await readReports(fake.reportPath)).length, 2)
    } finally {
      await dispatcher.shutdown()
    }
  })
})

test('a running DSH Computer Assignment accepts follow-up in the same Executor Session and Session ID', { timeout: 15_000 }, async () => {
  await withTemp(async (directory) => {
    const workDirectory = await makeWorkDir(directory)
    const fake = fakeBackend(directory, 'hold-first', {
      env: { FAKE_DSH_COMPUTER_HOLD_MS: '450' },
    })
    const dispatcher = makeDispatcher(directory, path.join(directory, 'worktrees'), [
      fake.backend,
    ])
    try {
      await dispatcher.initialize()
      const created = await dispatcher.start({
        chatId: 'oc_private',
        projectPath: '',
        workDirectory,
        accessMode: 'computer',
        instruction: COMPLEX_INSTRUCTION,
      })
      assert.equal(created.backend, 'computer-dsh')
      const delivered = await dispatcher.followUp(created.id, {
        chatId: 'oc_private',
        text: '继续刚才的任务，检查日志并运行测试',
        messageId: 'om_follow_same_session',
      })
      assert.equal(delivered.ok, true)
      assert.equal(delivered.handled, true)
      assert.equal(delivered.delivered, 'executor')
      const done = await waitFor(async () => {
        const task = await dispatcher.get(created.id, 'oc_private')
        return task?.status === 'completed' ? task : undefined
      })
      assert.match(done.result ?? '', /SECOND_TURN_READY:继续刚才的任务，检查日志并运行测试/)
      assert.equal(done.assignments?.length, 1)
      assert.equal(done.assignments?.[0]?.sessionId, SESSION_ID)
      assert.equal(done.workerSessionId, SESSION_ID)
      assert.equal(done.followUps?.length, 1)
      assert.equal(done.followUps?.[0]?.delivery, 'delivered')
      assert.equal(done.lastReport?.state, 'ready')

      const reports = await readReports(fake.reportPath)
      assert.equal(reports.length, 2)
      assert.equal(reports[0]?.sessionIdArg, null)
      assert.equal(reports[0]?.input, COMPLEX_INSTRUCTION)
      assert.equal(reports[1]?.sessionIdArg, SESSION_ID)
      assert.equal(reports[1]?.input, '继续刚才的任务，检查日志并运行测试')
      assert.deepEqual(reports[1]?.argv, [
        '--profile',
        'mylulu-computer',
        '--json',
        '--session-id',
        SESSION_ID,
        '-',
      ])
      assert.equal(reports[1]?.cwd, workDirectory)
      assert.equal(reports[1]?.profileArg, 'mylulu-computer')
      assert.equal(reports[1]?.dshHome, fake.dshHome)
    } finally {
      await dispatcher.shutdown()
    }
  })
})

test('an ended DSH Computer Ticket resumes its persisted Session in a new Assignment and stays recoverable after reload', { timeout: 15_000 }, async () => {
  await withTemp(async (directory) => {
    const workDirectory = await makeWorkDir(directory)
    const fake = fakeBackend(directory, 'hold-first')
    const dispatcher = makeDispatcher(directory, path.join(directory, 'worktrees'), [
      fake.backend,
    ])
    const context = new ConversationContextStore(path.join(directory, 'contexts.json'))
    const router = new TicketSubscriptionRouter({ workers: dispatcher, context })
    try {
      await dispatcher.initialize()
      const created = await dispatcher.start({
        chatId: 'oc_private',
        projectPath: '',
        workDirectory,
        accessMode: 'computer',
        instruction: COMPLEX_INSTRUCTION,
      })
      const first = await waitFor(async () => {
        const task = await dispatcher.get(created.id, 'oc_private')
        return task?.status === 'completed' ? task : undefined
      })
      assert.equal(first.result, 'FIRST_TURN_READY')
      assert.equal(first.workerSessionId, SESSION_ID)
      await context.update('oc_private', { lastTaskId: first.id })

      const routed = await router.route({
        scope: { chatId: 'oc_private', chatType: 'p2p' },
        text: '继续刚才的任务，检查日志并运行测试',
        messageId: 'om_continue_dsh_computer',
      })
      assert.equal(routed.handled, true)
      assert.equal(routed.action, 'continue')
      assert.equal(routed.ticketId, created.id)
      const resumed = await dispatcher.get(created.id, 'oc_private')
      assert.equal(resumed?.assignments?.length, 2)
      assert.equal(resumed?.assignments?.[1]?.sessionId, SESSION_ID)
      const second = await waitFor(async () => {
        const task = await dispatcher.get(created.id, 'oc_private')
        return task?.status === 'completed' && task.assignments?.length === 2
          ? task
          : undefined
      })
      assert.match(second.result ?? '', /SECOND_TURN_READY:继续刚才的任务，检查日志并运行测试/)
      assert.equal(second.workerSessionId, SESSION_ID)
      assert.equal(second.assignments?.[1]?.sessionId, SESSION_ID)
      assert.equal(second.assignments?.[1]?.status, 'ended')
      assert.equal(second.reports?.length, 2)
      assert.equal(second.lastReport?.state, 'ready')
      assert.equal(second.computerMode, 'dsh')
      assert.equal(second.backend, 'computer-dsh')

      const reports = await readReports(fake.reportPath)
      assert.equal(reports.length, 2)
      assert.equal(reports[1]?.sessionIdArg, SESSION_ID)
      assert.equal(reports[1]?.input, '继续刚才的任务，检查日志并运行测试')
      assert.equal(reports[1]?.cwd, workDirectory)

      const reloaded = await new TaskStore(path.join(directory, 'tasks.json')).get(created.id)
      assert.equal(reloaded?.backend, 'computer-dsh')
      assert.equal(reloaded?.computerMode, 'dsh')
      assert.equal(reloaded?.workerSessionId, SESSION_ID)
      assert.equal(reloaded?.workDirectory, workDirectory)
    } finally {
      await dispatcher.shutdown()
    }
  })
})

test('DSH Computer maps ask_user_question to a waiting Report and a follow-up resumes the same Session', { timeout: 15_000 }, async () => {
  await withTemp(async (directory) => {
    const workDirectory = await makeWorkDir(directory)
    const fake = fakeBackend(directory, 'ask')
    const dispatcher = makeDispatcher(directory, path.join(directory, 'worktrees'), [
      fake.backend,
    ])
    try {
      await dispatcher.initialize()
      const created = await dispatcher.start({
        chatId: 'oc_private',
        projectPath: '',
        workDirectory,
        accessMode: 'computer',
        instruction: COMPLEX_INSTRUCTION,
      })
      const waiting = await waitFor(async () => {
        const task = await dispatcher.get(created.id, 'oc_private')
        return task?.status === 'waiting' ? task : undefined
      })
      assert.equal(waiting.lastReport?.state, 'waiting')
      assert.equal(waiting.lastReport?.question, '要继续吗？')
      assert.equal(waiting.assignments?.[0]?.status, 'ended')
      assert.equal(waiting.assignments?.[0]?.sessionId, SESSION_ID)
      assert.equal(waiting.workerSessionId, SESSION_ID)
      assert.equal(waiting.subscription?.active, true)
      assert.equal(waiting.finishedAt, undefined)

      const resumed = await dispatcher.followUp(created.id, {
        chatId: 'oc_private',
        text: '继续，按原计划执行',
        messageId: 'om_answer_waiting',
      })
      assert.equal(resumed.ok, true)
      assert.equal(resumed.handled, true)
      const done = await waitFor(async () => {
        const task = await dispatcher.get(created.id, 'oc_private')
        return task?.status === 'completed' && task.assignments?.length === 2
          ? task
          : undefined
      })
      assert.equal(done.result, 'ANSWERED_OK:继续，按原计划执行')
      assert.equal(done.assignments?.[1]?.sessionId, SESSION_ID)
      assert.equal(done.workerSessionId, SESSION_ID)
      const reports = await readReports(fake.reportPath)
      assert.equal(reports.length, 2)
      assert.equal(reports[0]?.sessionIdArg, null)
      assert.equal(reports[1]?.sessionIdArg, SESSION_ID)
      assert.equal(reports[1]?.input, '继续，按原计划执行')
    } finally {
      await dispatcher.shutdown()
    }
  })
})

test('DSH Computer maps blocked reason to a blocked Report, preserves the Session, and can resume the same Session', { timeout: 15_000 }, async () => {
  await withTemp(async (directory) => {
    const workDirectory = await makeWorkDir(directory)
    const fake = fakeBackend(directory, 'blocked')
    const dispatcher = makeDispatcher(directory, path.join(directory, 'worktrees'), [
      fake.backend,
    ])
    try {
      await dispatcher.initialize()
      const created = await dispatcher.start({
        chatId: 'oc_private',
        projectPath: '',
        workDirectory,
        accessMode: 'computer',
        instruction: COMPLEX_INSTRUCTION,
      })
      const blocked = await waitFor(async () => {
        const task = await dispatcher.get(created.id, 'oc_private')
        return task?.status === 'blocked' ? task : undefined
      })
      assert.equal(blocked.lastReport?.state, 'blocked')
      assert.match(blocked.lastReport?.summary ?? '', /阻塞/)
      assert.equal(blocked.workerSessionId, SESSION_ID)
      assert.equal(blocked.assignments?.[0]?.sessionId, SESSION_ID)
      assert.equal(blocked.assignments?.[0]?.status, 'ended')
      assert.equal(blocked.subscription?.active, true)
      assert.equal(blocked.workDirectory, workDirectory)
      const reports = await readReports(fake.reportPath)
      assert.equal(reports.length, 1)
      assert.equal(reports[0]?.sessionIdArg, null)

      const resumed = await dispatcher.followUp(created.id, {
        chatId: 'oc_private',
        text: '权限已经处理，继续执行',
      })
      assert.equal(resumed.ok, true)
      const done = await waitFor(async () => {
        const task = await dispatcher.get(created.id, 'oc_private')
        return task?.status === 'completed' && task.assignments?.length === 2
          ? task
          : undefined
      })
      assert.equal(done.result, 'UNBLOCKED_OK:权限已经处理，继续执行')
      assert.equal(done.assignments?.[1]?.sessionId, SESSION_ID)
      const after = await readReports(fake.reportPath)
      assert.equal(after.length, 2)
      assert.equal(after[1]?.sessionIdArg, SESSION_ID)
    } finally {
      await dispatcher.shutdown()
    }
  })
})

test('DSH final text MYLULU_REPORT marker maps waiting and is stripped from the user-visible result', { timeout: 15_000 }, async () => {
  await withTemp(async (directory) => {
    const workDirectory = await makeWorkDir(directory)
    const fake = fakeBackend(directory, 'marker-waiting')
    const dispatcher = makeDispatcher(directory, path.join(directory, 'worktrees'), [
      fake.backend,
    ])
    try {
      await dispatcher.initialize()
      const created = await dispatcher.start({
        chatId: 'oc_private',
        projectPath: '',
        workDirectory,
        accessMode: 'computer',
        instruction: COMPLEX_INSTRUCTION,
      })
      const waiting = await waitFor(async () => {
        const task = await dispatcher.get(created.id, 'oc_private')
        return task?.status === 'waiting' ? task : undefined
      })
      assert.equal(waiting.lastReport?.state, 'waiting')
      assert.equal(waiting.lastReport?.question, '请提供日志文件路径')
      assert.equal(waiting.result?.includes('MYLULU_REPORT'), false)
      assert.match(waiting.result ?? '', /先检查了目录/)
      assert.equal(waiting.workerSessionId, SESSION_ID)
      assert.equal(waiting.subscription?.active, true)
    } finally {
      await dispatcher.shutdown()
    }
  })
})

test('DSH errors become safe failed Reports with workDirectory preserved and no raw stderr/error body', { timeout: 15_000 }, async () => {
  await withTemp(async (directory) => {
    const workDirectory = await makeWorkDir(directory)
    for (const scenario of ['error-event', 'error-final'] as const) {
      const subdir = path.join(directory, scenario)
      await mkdir(subdir, { recursive: true })
      const fake = fakeBackend(subdir, scenario)
      const dispatcher = makeDispatcher(subdir, path.join(subdir, 'worktrees'), [
        fake.backend,
      ])
      try {
        await dispatcher.initialize()
        const created = await dispatcher.start({
          chatId: 'oc_private',
          projectPath: '',
          workDirectory,
          accessMode: 'computer',
          instruction: COMPLEX_INSTRUCTION,
        })
        const failed = await waitFor(async () => {
          const task = await dispatcher.get(created.id, 'oc_private')
          return task?.status === 'failed' ? task : undefined
        })
        assert.equal(failed.lastReport?.state, 'failed')
        assert.equal(failed.workDirectory, workDirectory)
        assert.equal(failed.assignments?.[0]?.status, 'ended')
        assert.equal(failed.subscription?.active, false)
        assert.match(failed.error ?? '', /DSH|失败|计算机/)
        assert.doesNotMatch(failed.error ?? '', /sensitive/)
        assert.doesNotMatch(JSON.stringify(failed), /sensitive-error-detail|sensitive-final-error/)
      } finally {
        await dispatcher.shutdown()
      }
    }
  })
})

test('stopping a DSH Computer Ticket terminates its parent/child process group and records dropped', { timeout: 15_000 }, async () => {
  await withTemp(async (directory) => {
    const workDirectory = await makeWorkDir(directory)
    const fake = fakeBackend(directory, 'slow', { killGraceMs: 100 })
    const dispatcher = makeDispatcher(directory, path.join(directory, 'worktrees'), [
      fake.backend,
    ])
    try {
      await dispatcher.initialize()
      const created = await dispatcher.start({
        chatId: 'oc_private',
        projectPath: '',
        workDirectory,
        accessMode: 'computer',
        instruction: COMPLEX_INSTRUCTION,
      })
      const pids = await waitFor(async () => {
        try {
          return JSON.parse(await readFile(fake.pidFile, 'utf8')) as {
            parent: number
            child: number
          }
        } catch {
          return undefined
        }
      })
      const recorded = await waitFor(async () => {
        const task = await dispatcher.get(created.id, 'oc_private')
        return task?.workerSessionId ? task : undefined
      })
      assert.equal(recorded.workerSessionId, SESSION_ID)
      assert.equal(recorded.assignments?.[0]?.sessionId, SESSION_ID)
      const stopped = await dispatcher.stop(created.id, 'oc_private')
      assert.equal(stopped?.status, 'stopped')
      await waitForExit(pids.parent)
      await waitForExit(pids.child)
      const final = await waitFor(async () => {
        const task = await dispatcher.get(created.id, 'oc_private')
        return task?.lastReport ? task : undefined
      })
      assert.equal(final.status, 'stopped')
      assert.equal(final.lastReport?.state, 'dropped')
      assert.equal(final.stopReason, '用户请求停止')
      assert.equal(final.assignments?.[0]?.status, 'ended')
      assert.equal(final.workDirectory, workDirectory)
    } finally {
      await dispatcher.shutdown()
    }
  })
})

test('DSH Computer timeout kills a process group that ignores SIGTERM and records a failed Report', { timeout: 15_000 }, async () => {
  await withTemp(async (directory) => {
    const workDirectory = await makeWorkDir(directory)
    const fake = fakeBackend(directory, 'slow', {
      killGraceMs: 100,
      env: { FAKE_DSH_COMPUTER_IGNORE_SIGTERM: '1' },
    })
    const dispatcher = makeDispatcher(
      directory,
      path.join(directory, 'worktrees'),
      [fake.backend],
      { timeoutMs: 1_000 },
    )
    try {
      await dispatcher.initialize()
      const created = await dispatcher.start({
        chatId: 'oc_private',
        projectPath: '',
        workDirectory,
        accessMode: 'computer',
        instruction: COMPLEX_INSTRUCTION,
      })
      const pids = await waitFor(async () => {
        try {
          return JSON.parse(await readFile(fake.pidFile, 'utf8')) as {
            parent: number
            child: number
          }
        } catch {
          return undefined
        }
      })
      const failed = await waitFor(async () => {
        const task = await dispatcher.get(created.id, 'oc_private')
        return task?.status === 'failed' ? task : undefined
      })
      assert.match(failed.error ?? '', /超时/)
      assert.equal(failed.lastReport?.state, 'failed')
      assert.equal(failed.workDirectory, workDirectory)
      assert.equal(failed.assignments?.[0]?.status, 'ended')
      await waitForExit(pids.parent)
      await waitForExit(pids.child)
    } finally {
      await dispatcher.shutdown()
    }
  })
})

test('restart marks a running DSH Computer Ticket needs-review and never starts dsh again', { timeout: 15_000 }, async () => {
  await withTemp(async (directory) => {
    const workDirectory = await makeWorkDir(directory)
    const file = path.join(directory, 'tasks.json')
    const seed = new TaskStore(file)
    await seed.upsert({
      id: 'task-dsh-computer-restart',
      ticketId: 'task-dsh-computer-restart',
      source: 'feishu',
      chatId: 'oc_private',
      projectPath: workDirectory,
      worktreePath: workDirectory,
      workDirectory,
      accessMode: 'computer',
      computerMode: 'dsh',
      backend: 'computer-dsh',
      instruction: COMPLEX_INSTRUCTION,
      status: 'running',
      createdAt: '2026-12-30T01:00:00.000Z',
      startedAt: '2026-12-30T01:00:01.000Z',
      workerSessionId: SESSION_ID,
      assignmentId: 'assign-old',
      assignments: [
        {
          id: 'assign-old',
          ticketId: 'task-dsh-computer-restart',
          executor: 'computer-dsh',
          sessionId: SESSION_ID,
          status: 'running',
          startedAt: '2026-12-30T01:00:01.000Z',
          backend: 'computer-dsh',
          accessMode: 'computer',
          workDirectory,
        },
      ],
      mandate: {
        requestedBy: 'oc_private',
        scope: `computer:${workDirectory}`,
      },
      subscription: {
        active: true,
        source: 'feishu',
        chatId: 'oc_private',
        createdAt: '2026-12-30T01:00:00.000Z',
      },
    } satisfies WorkerTask)
    const fake = fakeBackend(directory, 'ready')
    let starts = 0
    const countingBackend: WorkerBackend = {
      name: 'computer-dsh',
      async start(spec: WorkerSpec) {
        starts += 1
        return fake.backend.start(spec)
      },
    }
    const dispatcher = makeDispatcher(directory, path.join(directory, 'worktrees'), [
      countingBackend,
    ])
    try {
      await dispatcher.initialize()
      const ticket = await dispatcher.getTicket('task-dsh-computer-restart', 'oc_private')
      assert.ok(ticket)
      assert.equal(ticket.status, 'needs-review')
      assert.equal(ticket.backend, 'computer-dsh')
      assert.equal(ticket.computerMode, 'dsh')
      assert.equal(ticket.workDirectory, workDirectory)
      assert.equal(ticket.subscription?.active, false)
      assert.equal(ticket.assignments[0]?.status, 'ended')
      assert.equal(ticket.lastReport?.state, 'blocked')
      assert.match(ticket.lastReport?.summary ?? '', /重启/)
      assert.equal(starts, 0)
      assert.deepEqual(await readReports(fake.reportPath), [])
    } finally {
      await dispatcher.shutdown()
    }
  })
})
