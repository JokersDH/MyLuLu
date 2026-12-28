import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

import type { Incoming, SendText } from '../src/channels/feishu.js'
import { handleProjectCommand } from '../src/projects/commands.js'
import { ProjectError, ProjectStore } from '../src/projects/registry.js'
import { createDshHandler } from '../src/runtime/bot.js'
import { ConversationQueue } from '../src/runtime/conversation-queue.js'
import { ConversationContextStore } from '../src/runtime/conversation-context.js'
import type { ConversationScope } from '../src/runtime/scope.js'
import { Scheduler } from '../src/schedules/scheduler.js'
import { ScheduleStore } from '../src/schedules/store.js'
import { ToolActionLedger, type ToolActionResult } from '../src/tools/action-ledger.js'
import { CoordinatorToolRuntime } from '../src/tools/runtime.js'
import { MemoryStore } from '../src/memory/store.js'
import { WorkerDispatcher } from '../src/workers/dispatcher.js'
import { TaskStore } from '../src/workers/store.js'
import type {
  WorkerBackend,
  WorkerRequest,
  WorkerTask,
} from '../src/workers/types.js'

const execFileAsync = promisify(execFile)
const FIXED_NOW = new Date('2026-12-29T00:00:00.000Z')

async function withTemp(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mylulu-e10-'))
  try {
    await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function initRepo(directory: string): Promise<string> {
  await mkdir(directory, { recursive: true })
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'MyLuLu Test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'MyLuLu Test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
    GIT_TERMINAL_PROMPT: '0',
  }
  await execFileAsync('git', ['init', '-q', directory], { env })
  await writeFile(path.join(directory, 'README.md'), 'base\n', 'utf8')
  await execFileAsync('git', ['-C', directory, 'add', 'README.md'], { env })
  await execFileAsync('git', ['-C', directory, 'commit', '-q', '-m', 'base'], { env })
  const { stdout } = await execFileAsync('git', ['-C', directory, 'rev-parse', 'HEAD'], { env })
  return stdout.trim()
}

class StubWorkers {
  readonly starts: WorkerRequest[] = []
  readonly tasks = new Map<string, WorkerTask>()
  private next = 0

  async start(request: WorkerRequest): Promise<WorkerTask> {
    this.starts.push(request)
    const id = `task-${++this.next}`
    const task: WorkerTask = {
      id,
      chatId: request.chatId,
      projectPath: request.projectPath,
      worktreePath: `/tmp/mylulu-worktrees/${id}`,
      instruction: request.instruction,
      backend: request.backend ?? 'codex',
      status: 'running',
      createdAt: new Date().toISOString(),
      baseCommit: '1234567890abcdef1234567890abcdef12345678',
      ...(request.chatType === 'group' ? { chatType: 'group' as const } : {}),
      ...(request.threadId ? { threadId: request.threadId } : {}),
      ...(request.sourceMessageId ? { sourceMessageId: request.sourceMessageId } : {}),
    }
    this.tasks.set(id, task)
    return { ...task }
  }

  private visible(chatId?: string, threadId?: string): WorkerTask[] {
    return [...this.tasks.values()].filter((task) => {
      if (chatId !== undefined && task.chatId !== chatId) return false
      if (chatId !== undefined || threadId !== undefined) {
        return (task.threadId ?? undefined) === (threadId ?? undefined)
      }
      return true
    })
  }

  async list(chatId?: string, threadId?: string): Promise<WorkerTask[]> {
    return this.visible(chatId, threadId).map((task) => ({ ...task }))
  }

  async get(id: string, chatId?: string, threadId?: string): Promise<WorkerTask | undefined> {
    if (!this.visible(chatId, threadId).some((task) => task.id === id)) return undefined
    const task = this.tasks.get(id)
    return task ? { ...task } : undefined
  }

  async stop(id: string, chatId?: string, threadId?: string): Promise<WorkerTask | undefined> {
    if (!this.visible(chatId, threadId).some((task) => task.id === id)) return undefined
    const task = this.tasks.get(id)
    if (!task) return undefined
    task.status = 'stopped'
    return { ...task }
  }
}

function incoming(text: string, overrides: Partial<Incoming> = {}): Incoming {
  return {
    chatId: 'oc_private',
    messageId: `om_${Math.random()}`,
    text,
    ...overrides,
  }
}

test('E10 registry resolves aliases and default backends across restart, spaces, conflicts and removal', async () => {
  await withTemp(async (directory) => {
    const rawRepoA = path.join(directory, 'demo project')
    const rawRepoB = path.join(directory, 'other')
    const headA = await initRepo(rawRepoA)
    await initRepo(rawRepoB)
    const repoA = await realpath(rawRepoA)
    const repoB = await realpath(rawRepoB)
    const file = path.join(directory, 'bot', 'projects.json')
    const store = new ProjectStore(file)

    const added = await store.add({
      name: 'demo',
      path: repoA,
      defaultBackend: 'dsh',
      description: '临时验收仓库',
    })
    assert.equal(added.name, 'demo')
    assert.equal(added.path, repoA)
    assert.equal(added.defaultBackend, 'dsh')
    assert.deepEqual(added.aliases, [])
    assert.equal(headA.length >= 7, true)

    await store.addAlias('demo', '演示项目')
    const resolved = await store.resolve('演示项目')
    assert.equal(resolved.ok, true)
    assert.equal(resolved.projectPath, repoA)
    assert.equal(resolved.backend, 'dsh')
    assert.equal(resolved.displayName, 'demo')

    const reopened = new ProjectStore(file)
    const afterRestart = await reopened.resolve('演示项目')
    assert.equal(afterRestart.ok, true)
    assert.equal(afterRestart.projectPath, repoA)
    assert.equal((await reopened.list()).length, 1)

    await reopened.add({ name: 'other', path: repoB, defaultBackend: 'codex' })
    await assert.rejects(() => reopened.add({ name: 'demo', path: repoB }), ProjectError)
    await assert.rejects(() => reopened.addAlias('other', '演示项目'), /已映射/)
    await assert.rejects(() => reopened.addAlias('other', 'demo'), /已映射/)
    await assert.rejects(() => reopened.addAlias('other', 'other'), /已映射/)
    assert.deepEqual((await reopened.get('demo'))?.aliases, ['演示项目'])

    const explicit = await reopened.resolve('demo')
    assert.equal(explicit.ok, true)
    assert.equal(explicit.backend, 'dsh')
    const updated = await reopened.setBackend('demo', 'codex')
    assert.equal(updated.defaultBackend, 'codex')
    assert.equal((await reopened.resolve('demo')).backend, 'codex')

    // Similar-looking unknown names are not guessed.
    const unknown = await reopened.resolve('dem')
    assert.equal(unknown.ok, false)
    assert.equal(unknown.clarify, true)

    const removed = await reopened.remove('演示项目')
    assert.equal(removed?.name, 'demo')
    assert.equal((await reopened.resolve('demo')).ok, false)
    assert.equal(await readFile(path.join(repoA, 'README.md'), 'utf8'), 'base\n')
    assert.equal((await reopened.list()).map((record) => record.name).join(','), 'other')

    await reopened.add({ name: 'temp', path: repoA, defaultBackend: 'dsh' })
    await rename(repoA, path.join(directory, 'demo moved'))
    const invalid = await reopened.resolve('temp')
    assert.equal(invalid.ok, false)
    assert.match(invalid.error ?? '', /失效|Git 仓库/)
  })
})

test('E10 project commands parse quoted space paths, aliases, backend changes and private-only errors', async () => {
  await withTemp(async (directory) => {
    const rawRepo = path.join(directory, 'space repo')
    await initRepo(rawRepo)
    const repo = await realpath(rawRepo)
    const store = new ProjectStore(path.join(directory, 'projects.json'))

    const addReply = await handleProjectCommand(
      `/project add spaced "${repo}" --backend=dsh --description="临时 仓库"`,
      store,
    )
    assert.match(addReply ?? '', /已登记项目 spaced/)
    assert.match(addReply ?? '', /未提交的改动/)
    assert.equal((await store.resolve('spaced')).backend, 'dsh')

    await handleProjectCommand('/project alias spaced 空格项目', store)
    const aliasReply = await handleProjectCommand('/project show 空格项目', store)
    assert.match(aliasReply ?? '', /项目：spaced/)
    assert.match(aliasReply ?? '', new RegExp(repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))

    const listReply = await handleProjectCommand('/projects', store)
    assert.match(listReply ?? '', /spaced/)
    assert.match(listReply ?? '', /空格项目/)
    assert.match(listReply ?? '', /space repo/)

    await handleProjectCommand('/project set spaced --backend=codex', store)
    assert.equal((await store.get('spaced'))?.defaultBackend, 'codex')
    const setReply = await handleProjectCommand('/project set spaced --backend=dsh', store)
    assert.match(setReply ?? '', /默认后端已设为 dsh/)

    const missing = await handleProjectCommand('/project show missing', store)
    assert.equal(missing, '没有找到这个项目。')
    const removed = await handleProjectCommand('/project remove 空格项目', store)
    assert.match(removed ?? '', /已移除项目映射 spaced/)
    assert.equal((await store.list()).length, 0)
  })
})

test('E10 slash task commands and natural-language tools reuse the same registry and explicit backend override', async () => {
  await withTemp(async (directory) => {
    const rawRepo = path.join(directory, 'demo repo')
    await initRepo(rawRepo)
    const repo = await realpath(rawRepo)
    const store = new ProjectStore(path.join(directory, 'projects.json'))
    await store.add({ name: 'demo', path: repo, defaultBackend: 'dsh' })
    await store.addAlias('demo', '演示项目')

    const workers = new StubWorkers()
    const context = new ConversationContextStore(path.join(directory, 'contexts.json'))
    const memory = new MemoryStore(directory)
    await memory.initialize()
    const scheduler = new Scheduler({
      store: new ScheduleStore(path.join(directory, 'schedules.json')),
      executor: async () => ({ status: 'completed', result: 'ok', alreadySent: false }),
      defaultTimezone: 'Asia/Shanghai',
      now: () => FIXED_NOW,
    })
    const runtime = new CoordinatorToolRuntime({
      workers,
      schedules: scheduler,
      memory,
      timezone: 'Asia/Shanghai',
      context,
      ledger: new ToolActionLedger(path.join(directory, 'tool-actions.json')),
      projects: store,
      now: () => FIXED_NOW,
    })
    await runtime.start()
    try {
      const handler = createDshHandler({
        ask: async () => ({ text: 'DSH', sessionId: 'session-one' }),
        sessions: {
          async get() {
            return undefined
          },
          async set() {},
          async clear() {},
        },
        workers,
        projects: store,
        conversationContext: context,
        scheduleTimezone: 'Asia/Shanghai',
        schedules: scheduler,
        conversationQueue: new ConversationQueue(),
      })
      const replies: string[] = []
      const sendText: SendText = async (_chatId, text) => {
        replies.push(text)
      }

      await handler(incoming('/task 演示项目 :: 补一条测试'), sendText)
      assert.equal(workers.starts.length, 1)
      assert.equal(workers.starts[0]?.projectPath, repo)
      assert.equal(workers.starts[0]?.backend, 'dsh')
      assert.match(replies.at(-1) ?? '', /基准提交/)
      assert.equal((await context.get('oc_private')).lastProject, 'demo')

      await handler(incoming('/task --backend=codex 演示项目 :: 复核覆盖'), sendText)
      assert.equal(workers.starts[1]?.projectPath, repo)
      assert.equal(workers.starts[1]?.backend, 'codex')

      await handler(incoming('/task 不存在的项目 :: 不要启动'), sendText)
      assert.equal(workers.starts.length, 2)
      assert.match(replies.at(-1) ?? '', /找不到项目/)

      await handler(
        incoming('/projects', { chatType: 'group', chatId: 'oc_group', threadId: 'omt_a' }),
        sendText,
      )
      assert.match(replies.at(-1) ?? '', /项目操作请在私聊中使用/)
      assert.equal(workers.starts.length, 2)

      const before = workers.starts.length
      const turn = runtime.beginTurn(
        { chatId: 'oc_private', chatType: 'p2p', sourceMessageId: 'om_tool_alias' },
        '用演示项目补测试',
      )
      const fetchTool = async (body: unknown): Promise<ToolActionResult> => {
        const response = await fetch(turn.env.MYLULU_TOOL_URL ?? '', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${turn.env.MYLULU_TOOL_TOKEN}`,
          },
          body: JSON.stringify(body),
        })
        return (await response.json()) as ToolActionResult
      }
      try {
        const byAlias = await fetchTool({
          tool: 'worker_start',
          args: { project: '演示项目', instruction: '补测试' },
          callId: 'call_alias',
        })
        assert.equal(byAlias.ok, true)
        assert.equal(byAlias.backend, 'dsh')
        assert.equal(workers.starts.at(-1)?.projectPath, repo)
        assert.equal(workers.starts.length, before + 1)
      } finally {
        turn.close()
      }

      const turn2 = runtime.beginTurn(
        { chatId: 'oc_private', chatType: 'p2p', sourceMessageId: 'om_tool_reuse' },
        '再用 Codex 检查一下这个项目',
      )
      try {
        const response = await fetch(turn2.env.MYLULU_TOOL_URL ?? '', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${turn2.env.MYLULU_TOOL_TOKEN}`,
          },
          body: JSON.stringify({
            tool: 'worker_start',
            args: { backend: 'codex', instruction: '复核覆盖' },
            callId: 'call_reuse',
          }),
        })
        const reused = (await response.json()) as ToolActionResult
        assert.equal(reused.ok, true)
        assert.equal(reused.backend, 'codex')
        assert.equal(workers.starts.at(-1)?.projectPath, repo)
        assert.equal(workers.starts.at(-1)?.backend, 'codex')
      } finally {
        turn2.close()
      }
    } finally {
      await runtime.close()
    }
  })
})

test('E10 WorkerDispatcher records the committed HEAD and creates the worktree from it without main worktree changes', async () => {
  await withTemp(async (directory) => {
    const rawRepo = path.join(directory, 'repo')
    const baseCommit = await initRepo(rawRepo)
    const repo = await realpath(rawRepo)
    await writeFile(path.join(repo, 'uncommitted.txt'), 'not in worktree\n', 'utf8')
    await writeFile(path.join(repo, 'README.md'), 'changed but uncommitted\n', 'utf8')

    const seen: Array<{ worktreePath: string; projectPath: string }> = []
    const backend: WorkerBackend = {
      name: 'codex',
      async start(spec) {
        seen.push({ worktreePath: spec.worktreePath, projectPath: spec.projectPath })
        return {
          stop() {},
          async wait() {
            return { result: 'WORKTREE_OK' }
          },
        }
      },
    }
    const taskFile = path.join(directory, 'tasks.json')
    const dispatcher = new WorkerDispatcher({
      taskStore: new TaskStore(taskFile),
      worktreeRoot: path.join(directory, 'worktrees'),
      backends: [backend],
    })
    await dispatcher.initialize()
    try {
      const task = await dispatcher.start({
        chatId: 'oc_private',
        projectPath: repo,
        instruction: '检查基准',
        backend: 'codex',
      })
      assert.equal(task.baseCommit, baseCommit)
      const finished = await dispatcher.waitForCompletion(task.id)
      assert.equal(finished?.status, 'completed')
      assert.equal(finished?.result, 'WORKTREE_OK')
      assert.equal(finished?.baseCommit, baseCommit)
      assert.equal(seen.length, 1)
      assert.notEqual(seen[0]?.worktreePath, repo)
      assert.equal(seen[0]?.projectPath, repo)

      const { stdout: worktreeHead } = await execFileAsync('git', [
        '-C',
        seen[0]?.worktreePath ?? '',
        'rev-parse',
        'HEAD',
      ])
      assert.equal(worktreeHead.trim(), baseCommit)
      const { stdout: worktreeReadme } = await execFileAsync('git', [
        '-C',
        seen[0]?.worktreePath ?? '',
        'show',
        'HEAD:README.md',
      ])
      assert.equal(worktreeReadme, 'base\n')
      await assert.rejects(() => readFile(path.join(seen[0]?.worktreePath ?? '', 'uncommitted.txt'), 'utf8'))
      assert.equal(await readFile(path.join(repo, 'uncommitted.txt'), 'utf8'), 'not in worktree\n')
      assert.equal(await readFile(path.join(repo, 'README.md'), 'utf8'), 'changed but uncommitted\n')

      const reloaded = new TaskStore(taskFile)
      await reloaded.initialize()
      assert.equal((await reloaded.get(task.id))?.baseCommit, baseCommit)
    } finally {
      await dispatcher.shutdown()
      for (const spec of seen) {
        await execFileAsync('git', ['-C', repo, 'worktree', 'remove', '--force', spec.worktreePath]).catch(() => undefined)
      }
    }
  })
})

test('E10 /new clears the reusable project reference while the registry remains', async () => {
  await withTemp(async (directory) => {
    const repo = path.join(directory, 'repo')
    await initRepo(repo)
    const store = new ProjectStore(path.join(directory, 'projects.json'))
    await store.add({ name: 'demo', path: repo, defaultBackend: 'dsh' })
    const workers = new StubWorkers()
    const context = new ConversationContextStore(path.join(directory, 'contexts.json'))
    const handler = createDshHandler({
      ask: async () => ({ text: 'DSH', sessionId: 'session-one' }),
      sessions: {
        async get() {
          return undefined
        },
        async set() {},
        async clear() {},
      },
      workers,
      projects: store,
      conversationContext: context,
      conversationQueue: new ConversationQueue(),
    })
    const replies: string[] = []
    const sendText: SendText = async (_chatId, text) => {
      replies.push(text)
    }
    await handler(incoming('/task demo :: 记录引用'), sendText)
    assert.equal((await context.get('oc_private')).lastProject, 'demo')
    await handler(incoming('/new'), sendText)
    assert.equal(replies.at(-1), '已开启新对话')
    assert.equal((await context.get('oc_private')).lastProject, undefined)
    assert.equal(workers.tasks.get('task-1')?.status, 'running')
    assert.equal((await store.resolve('demo')).ok, true)
    assert.equal(workers.starts.length, 1)
  })
})


test('E10 corrupt projects.json is preserved and reported without overwriting', async () => {
  await withTemp(async (directory) => {
    const file = path.join(directory, 'projects.json')
    await writeFile(file, '{"broken":', 'utf8')
    const store = new ProjectStore(file)
    await assert.rejects(() => store.list(), /projects\.json/)
    await assert.rejects(() => store.add({ name: 'demo', path: directory }), /projects\.json/)
    assert.equal(await readFile(file, 'utf8'), '{"broken":')
  })
})
