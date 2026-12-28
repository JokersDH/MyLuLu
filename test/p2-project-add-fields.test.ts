import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

import { MemoryStore } from '../src/memory/store.js'
import { ProjectError, ProjectStore } from '../src/projects/registry.js'
import { ConversationContextStore } from '../src/runtime/conversation-context.js'
import { Scheduler } from '../src/schedules/scheduler.js'
import { ScheduleStore } from '../src/schedules/store.js'
import { ToolActionLedger, type ToolActionResult } from '../src/tools/action-ledger.js'
import type { IntentReviewRequest } from '../src/tools/intent-reviewer.js'
import { CoordinatorToolRuntime } from '../src/tools/runtime.js'
import type { WorkerRequest, WorkerTask } from '../src/workers/types.js'

const execFileAsync = promisify(execFile)
const FIXED_NOW = new Date('2026-12-29T00:00:00.000Z')
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'MyLuLu Test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'MyLuLu Test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
  GIT_TERMINAL_PROMPT: '0',
}

async function withTemp(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mylulu-p2-'))
  try {
    await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function initRepo(directory: string): Promise<string> {
  await mkdir(directory, { recursive: true })
  await writeFile(path.join(directory, 'README.md'), 'base\n', 'utf8')
  await execFileAsync('git', ['init', '-q', directory], { env: GIT_ENV })
  await execFileAsync('git', ['-C', directory, 'add', 'README.md'], { env: GIT_ENV })
  await execFileAsync('git', ['-C', directory, 'commit', '-q', '-m', 'base'], { env: GIT_ENV })
  return await realpath(directory)
}

class StubWorkers {
  readonly starts: WorkerRequest[] = []
  readonly tasks = new Map<string, WorkerTask>()

  async start(request: WorkerRequest): Promise<WorkerTask> {
    this.starts.push(request)
    const id = `task-${this.starts.length}`
    const created: WorkerTask = {
      id,
      chatId: request.chatId,
      projectPath: request.projectPath,
      worktreePath: `/worktrees/${id}`,
      instruction: request.instruction,
      backend: request.backend ?? 'codex',
      status: 'running',
      createdAt: FIXED_NOW.toISOString(),
      baseCommit: '1234567890abcdef1234567890abcdef12345678',
      ...(request.sourceMessageId ? { sourceMessageId: request.sourceMessageId } : {}),
    }
    this.tasks.set(id, created)
    return { ...created }
  }

  async list(chatId?: string): Promise<WorkerTask[]> {
    return [...this.tasks.values()]
      .filter((item) => chatId === undefined || item.chatId === chatId)
      .map((item) => ({ ...item }))
  }

  async get(id: string): Promise<WorkerTask | undefined> {
    const item = this.tasks.get(id)
    return item ? { ...item } : undefined
  }

  async stop(id: string): Promise<WorkerTask | undefined> {
    const item = this.tasks.get(id)
    if (!item) return undefined
    item.status = 'stopped'
    return { ...item }
  }
}

async function setup(directory: string, reviewer: (request: IntentReviewRequest) => Promise<{ allow: boolean; clarify?: string }>) {
  const workers = new StubWorkers()
  const memory = new MemoryStore(directory)
  await memory.initialize()
  const projects = new ProjectStore(path.join(directory, 'projects.json'))
  const context = new ConversationContextStore(path.join(directory, 'contexts.json'))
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
    projects,
    ledger: new ToolActionLedger(path.join(directory, 'tool-actions.json')),
    intentReviewer: reviewer,
    now: () => FIXED_NOW,
  })
  await runtime.start()
  return { runtime, workers, memory, projects, context, scheduler }
}

async function callTool(
  runtime: CoordinatorToolRuntime,
  userText: string,
  tool: string,
  args: Record<string, unknown> = {},
): Promise<ToolActionResult> {
  const turn = runtime.beginTurn(
    { chatId: 'oc_private', chatType: 'p2p', sourceMessageId: `om_${Math.random()}` },
    userText,
  )
  try {
    const response = await fetch(turn.env.MYLULU_TOOL_URL ?? '', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${turn.env.MYLULU_TOOL_TOKEN}`,
      },
      body: JSON.stringify({ tool, args, callId: 'call_p2' }),
    })
    return (await response.json()) as ToolActionResult
  } finally {
    turn.close()
  }
}

test('P2 ProjectStore.add validates and writes name, aliases, backend and description in one atomic record', async () => {
  await withTemp(async (directory) => {
    const repoA = await initRepo(path.join(directory, 'repo-a'))
    const repoB = await initRepo(path.join(directory, 'repo-b'))
    const file = path.join(directory, 'projects.json')
    const store = new ProjectStore(file)

    const added = await store.add({
      name: 'demo',
      path: repoA,
      aliases: ['演示项目', '小演示'],
      defaultBackend: 'dsh',
      description: '验收项目',
    })
    assert.equal(added.name, 'demo')
    assert.equal(added.path, repoA)
    assert.equal(added.defaultBackend, 'dsh')
    assert.equal(added.description, '验收项目')
    assert.deepEqual(added.aliases, ['演示项目', '小演示'])
    assert.equal((await store.resolve('演示项目')).ok, true)
    assert.equal((await store.resolve('小演示')).ok, true)

    const reopened = new ProjectStore(file)
    const afterRestart = await reopened.get('demo')
    assert.equal(afterRestart?.defaultBackend, 'dsh')
    assert.equal(afterRestart?.description, '验收项目')
    assert.deepEqual(afterRestart?.aliases, ['演示项目', '小演示'])
    assert.equal((await reopened.resolve('演示项目')).projectPath, repoA)

    const beforeConflict = await readFile(file, 'utf8')
    await assert.rejects(
      () =>
        reopened.add({
          name: 'other',
          path: repoB,
          aliases: ['演示项目'],
          defaultBackend: 'codex',
        }),
      ProjectError,
    )
    assert.equal(await reopened.get('other'), undefined)
    assert.equal(await readFile(file, 'utf8'), beforeConflict)
    await assert.rejects(
      () => reopened.add({ name: 'same', path: repoB, aliases: ['same'] }),
      /别名|冲突/,
    )
    assert.equal(await reopened.get('same'), undefined)
    assert.equal(await readFile(file, 'utf8'), beforeConflict)
    await assert.rejects(
      () => reopened.add({ name: 'bad-path', path: path.join(directory, 'missing'), aliases: ['坏路径'] }),
      ProjectError,
    )
    assert.equal(await reopened.get('bad-path'), undefined)
    assert.equal(await readFile(file, 'utf8'), beforeConflict)
  })
})

test('P2 natural-language project add persists alias/aliases/backend/description and alias resolves for DSH default and Codex override', async () => {
  await withTemp(async (directory) => {
    const repo = await initRepo(path.join(directory, 'demo-repo'))
    const requests: IntentReviewRequest[] = []
    const setupResult = await setup(directory, async (request) => {
      requests.push(request)
      return { allow: true }
    })
    try {
      const added = await callTool(
        setupResult.runtime,
        '把这个目录登记为 demo，别名演示项目，默认用 DSH',
        'project_manage',
        {
          action: 'add',
          name: 'demo',
          path: repo,
          alias: '演示项目',
          aliases: ['小演示'],
          backend: 'dsh',
          description: '验收项目',
        },
      )
      assert.equal(added.ok, true)
      const record = await setupResult.projects.get('demo')
      assert.ok(record)
      assert.equal(record.path, repo)
      assert.equal(record.defaultBackend, 'dsh')
      assert.equal(record.description, '验收项目')
      assert.deepEqual(record.aliases, ['演示项目', '小演示'])
      assert.equal((await setupResult.context.get('oc_private')).lastProject, 'demo')
      assert.deepEqual(requests[0]?.target?.aliases, ['演示项目', '小演示'])
      assert.equal(requests[0]?.target?.backend, 'dsh')

      const dshTask = await callTool(
        setupResult.runtime,
        '帮我分析一下演示项目的代码结构',
        'worker_start',
        { project: '演示项目', instruction: '分析代码结构' },
      )
      assert.equal(dshTask.ok, true)
      assert.equal(setupResult.workers.starts.at(-1)?.projectPath, repo)
      assert.equal(setupResult.workers.starts.at(-1)?.backend, 'dsh')
      assert.equal(setupResult.workers.tasks.get(String(dshTask.taskId))?.backend, 'dsh')
      assert.equal((await setupResult.context.get('oc_private')).lastProject, 'demo')

      const codexTask = await callTool(
        setupResult.runtime,
        '这次换 Codex 帮我补一条测试',
        'worker_start',
        { project: '演示项目', backend: 'codex', instruction: '补一条测试' },
      )
      assert.equal(codexTask.ok, true)
      assert.equal(setupResult.workers.starts.at(-1)?.projectPath, repo)
      assert.equal(setupResult.workers.starts.at(-1)?.backend, 'codex')
      assert.equal(setupResult.workers.tasks.get(String(codexTask.taskId))?.backend, 'codex')
      assert.equal(setupResult.workers.tasks.get(String(codexTask.taskId))?.projectPath, repo)

      // After /new or a natural reset, a model-supplied project guess is not
      // an explicit user reference; naming the alias is.
      await setupResult.context.clear('oc_private')
      const afterResetGuess = await callTool(
        setupResult.runtime,
        '继续处理刚才那个项目',
        'worker_start',
        { project: '演示项目', instruction: '继续处理刚才那个项目' },
      )
      assert.equal(afterResetGuess.ok, false)
      assert.equal(afterResetGuess.clarify, true)
      assert.equal(setupResult.workers.starts.length, 2)
      const afterResetNamed = await callTool(
        setupResult.runtime,
        '继续处理演示项目',
        'worker_start',
        { project: '演示项目', instruction: '继续处理演示项目' },
      )
      assert.equal(afterResetNamed.ok, true)
      assert.equal(setupResult.workers.starts.length, 3)
      assert.equal(setupResult.workers.starts.at(-1)?.projectPath, repo)
      assert.equal(setupResult.workers.starts.at(-1)?.backend, 'dsh')

      await setupResult.context.clear('oc_private')
      const showAfterResetGuess = await callTool(
        setupResult.runtime,
        '继续处理刚才那个项目',
        'project_manage',
        { action: 'show', name: '演示项目' },
      )
      assert.equal(showAfterResetGuess.ok, false)
      assert.equal(showAfterResetGuess.clarify, true)
      assert.equal((await setupResult.context.get('oc_private')).lastProject, undefined)
      const showAfterResetNamed = await callTool(
        setupResult.runtime,
        '演示项目默认用哪个 Agent？',
        'project_manage',
        { action: 'show', name: '演示项目' },
      )
      assert.equal(showAfterResetNamed.ok, true)
      assert.equal((showAfterResetNamed.project as { name: string }).name, 'demo')
      assert.equal((await setupResult.context.get('oc_private')).lastProject, 'demo')

      const reopened = new ProjectStore(path.join(directory, 'projects.json'))
      const persisted = await reopened.get('demo')
      assert.equal(persisted?.defaultBackend, 'dsh')
      assert.equal(persisted?.description, '验收项目')
      assert.deepEqual(persisted?.aliases, ['演示项目', '小演示'])
      assert.equal((await reopened.resolve('小演示')).backend, 'dsh')
    } finally {
      await setupResult.runtime.close()
      await setupResult.scheduler.stop()
    }
  })
})

test('P2 runtime project add rejects alias conflicts atomically without changing references', async () => {
  await withTemp(async (directory) => {
    const repoA = await initRepo(path.join(directory, 'repo-a'))
    const repoB = await initRepo(path.join(directory, 'repo-b'))
    const setupResult = await setup(directory, async () => ({ allow: true }))
    try {
      await setupResult.projects.add({ name: 'existing', path: repoA, aliases: ['演示项目'] })
      await setupResult.context.update('oc_private', { lastProject: 'existing' })
      const before = (await setupResult.projects.list())
      const failed = await callTool(
        setupResult.runtime,
        '把新仓库登记为 demo，别名叫演示项目，默认用 DSH',
        'project_manage',
        {
          action: 'add',
          name: 'demo',
          path: repoB,
          alias: '演示项目',
          backend: 'dsh',
        },
      )
      assert.equal(failed.ok, false)
      assert.deepEqual(await setupResult.projects.list(), before)
      assert.equal(await setupResult.projects.get('demo'), undefined)
      assert.equal((await setupResult.context.get('oc_private')).lastProject, 'existing')
    } finally {
      await setupResult.runtime.close()
      await setupResult.scheduler.stop()
    }
  })
})

test('P2 project_manage native schema advertises aliases and backend consistently', async () => {
  const source = await readFile(
    path.resolve('dsh-plugins/mylulu-tools/lib/index.js'),
    'utf8',
  )
  const start = source.indexOf("name: 'project_manage'")
  const end = source.indexOf("register(ctx, {", start + 1)
  assert.ok(start >= 0 && end > start)
  const block = source.slice(start, end)
  assert.match(block, /alias:\s*\{\s*type:\s*'string'/)
  assert.match(block, /aliases:\s*\{[\s\S]*?type:\s*'array'[\s\S]*?items:\s*\{\s*type:\s*'string'\s*\}/)
  assert.match(block, /backend:\s*\{[\s\S]*?enum:\s*\['codex',\s*'dsh'\]/)
})
