import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

import type { Incoming, SendText } from '../src/channels/feishu.js'
import { MemoryStore } from '../src/memory/store.js'
import { ProjectStore } from '../src/projects/registry.js'
import { createDshHandler } from '../src/runtime/bot.js'
import { ConversationQueue } from '../src/runtime/conversation-queue.js'
import { ConversationContextStore } from '../src/runtime/conversation-context.js'
import {
  TaskCardActions,
  type TaskCard,
  type TaskTransport,
} from '../src/runtime/task-card.js'
import { FeishuTaskNotifier } from '../src/runtime/task-notifier.js'
import { createScheduleExecutor } from '../src/schedules/executor.js'
import { Scheduler } from '../src/schedules/scheduler.js'
import { ScheduleStore } from '../src/schedules/store.js'
import type { ScheduleRecord } from '../src/schedules/types.js'
import { SkillStore } from '../src/skills/store.js'
import type { WorkerRequest, WorkerTask } from '../src/workers/types.js'

const execFileAsync = promisify(execFile)
const FIXED_NOW = new Date('2026-12-29T00:00:00.000Z')
const SECRET_PATH = '/tmp/mylulu-secret-project/path'

async function withTemp(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mylulu-r3-'))
  try {
    await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function initRepo(directory: string): Promise<void> {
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
}

class StubWorkers {
  readonly starts: WorkerRequest[] = []
  readonly listCalls: Array<[string | undefined, string | undefined]> = []
  readonly getCalls: string[] = []
  readonly stopCalls: string[] = []
  readonly tasks = new Map<string, WorkerTask>()

  constructor(seed: WorkerTask[] = []) {
    for (const task of seed) this.tasks.set(task.id, { ...task })
  }

  async start(request: WorkerRequest): Promise<WorkerTask> {
    this.starts.push(request)
    const id = `task-${this.starts.length}`
    const task: WorkerTask = {
      id,
      chatId: request.chatId,
      projectPath: request.projectPath,
      worktreePath: `/worktrees/${id}`,
      instruction: request.instruction,
      backend: request.backend ?? 'codex',
      status: 'running',
      createdAt: FIXED_NOW.toISOString(),
      ...(request.chatType === 'group' ? { chatType: 'group' as const } : {}),
      ...(request.threadId ? { threadId: request.threadId } : {}),
      ...(request.sourceMessageId ? { sourceMessageId: request.sourceMessageId } : {}),
    }
    this.tasks.set(id, task)
    return { ...task }
  }

  async list(chatId?: string, threadId?: string): Promise<WorkerTask[]> {
    this.listCalls.push([chatId, threadId])
    return [...this.tasks.values()]
      .filter((task) => (chatId === undefined ? true : task.chatId === chatId))
      .filter(
        (task) =>
          chatId === undefined && threadId === undefined
            ? true
            : (task.threadId ?? undefined) === (threadId ?? undefined),
      )
      .map((task) => ({ ...task }))
  }

  async get(id: string, chatId?: string, threadId?: string): Promise<WorkerTask | undefined> {
    this.getCalls.push(id)
    const task = this.tasks.get(id)
    if (!task) return undefined
    if (chatId !== undefined && task.chatId !== chatId) return undefined
    if (chatId !== undefined || threadId !== undefined) {
      if ((task.threadId ?? undefined) !== (threadId ?? undefined)) return undefined
    }
    return { ...task }
  }

  async stop(id: string, chatId?: string, threadId?: string): Promise<WorkerTask | undefined> {
    this.stopCalls.push(id)
    const task = await this.get(id, chatId, threadId)
    if (!task) return undefined
    task.status = 'stopped'
    this.tasks.set(id, task)
    return { ...task }
  }
}

function groupMessage(text: string, threadId = 'omt_a'): Incoming {
  return {
    chatId: 'oc_group',
    messageId: `om_${Math.random()}`,
    chatType: 'group',
    threadId,
    text,
  }
}

function privateMessage(text: string): Incoming {
  return {
    chatId: 'oc_private',
    messageId: `om_${Math.random()}`,
    text,
  }
}

async function setup(directory: string) {
  const rawRepo = path.join(directory, 'demo')
  await initRepo(rawRepo)
  const repo = await realpath(rawRepo)
  const projects = new ProjectStore(path.join(directory, 'projects.json'))
  await projects.add({ name: 'demo', path: repo, defaultBackend: 'dsh', description: '秘密描述' })
  await projects.addAlias('demo', '演示项目')
  const originalResolve = projects.resolve.bind(projects)
  let resolveCalls = 0
  projects.resolve = async (input, previous) => {
    resolveCalls += 1
    return originalResolve(input, previous)
  }
  const workers = new StubWorkers([
    {
      id: 'legacy-task',
      chatId: 'oc_group',
      projectPath: SECRET_PATH,
      worktreePath: '/worktrees/legacy-task',
      instruction: '隐私任务描述',
      backend: 'codex',
      status: 'running',
      createdAt: FIXED_NOW.toISOString(),
      chatType: 'group',
      threadId: 'omt_a',
      sourceMessageId: 'om_legacy',
    },
  ])
  const memory = new MemoryStore(directory)
  await memory.initialize()
  const context = new ConversationContextStore(path.join(directory, 'contexts.json'))
  const scheduler = new Scheduler({
    store: new ScheduleStore(path.join(directory, 'schedules.json')),
    executor: async () => ({ status: 'completed', result: 'ok', alreadySent: false }),
    defaultTimezone: 'Asia/Shanghai',
    now: () => FIXED_NOW,
  })
  const skills = new SkillStore(path.join(directory, 'skills'))
  const prompts: string[] = []
  const plainPrompts: string[] = []
  const handler = createDshHandler({
    ask: async (text) => {
      prompts.push(text)
      return { text: '私聊 DSH 回答', sessionId: 'session-private' }
    },
    plainAsk: async (text) => {
      plainPrompts.push(text)
      return { text: '群聊 DSH 回答', sessionId: 'session-group' }
    },
    sessions: {
      async get() {
        return undefined
      },
      async set() {},
      async clear() {},
    },
    memory,
    skills,
    workers,
    projects,
    schedules: scheduler,
    scheduleTimezone: 'Asia/Shanghai',
    conversationContext: context,
    conversationQueue: new ConversationQueue(),
    groupWorkingDirectory: path.join(directory, 'public'),
  })
  return {
    repo,
    projects,
    workers,
    memory,
    context,
    scheduler,
    skills,
    handler,
    prompts,
    plainPrompts,
    resolveCalls: () => resolveCalls,
  }
}

test('R3 group project commands are blocked before project resolution and private commands still work', async () => {
  await withTemp(async (directory) => {
    const setupResult = await setup(directory)
    const replies: string[] = []
    const sendText: SendText = async (_chatId, text) => {
      replies.push(text)
    }
    try {
      for (const text of [
        '/task 演示项目 :: 查看项目',
        `/task --backend=dsh ${setupResult.repo} :: 查看项目`,
        `/task --backend=codex /abs/path :: 查看项目`,
        '/status',
        '/status legacy-task',
        '/result legacy-task',
        '/stop legacy-task',
      ]) {
        await setupResult.handler(groupMessage(text), sendText)
        assert.equal(replies.at(-1), '项目操作请在私聊中使用', text)
      }
      assert.equal(setupResult.workers.starts.length, 0)
      assert.equal(setupResult.workers.listCalls.length, 0)
      assert.equal(setupResult.workers.getCalls.length, 0)
      assert.equal(setupResult.workers.stopCalls.length, 0)
      assert.equal(setupResult.resolveCalls(), 0)

      await setupResult.handler(
        privateMessage('/task 演示项目 :: 查看项目'),
        sendText,
      )
      assert.equal(setupResult.workers.starts.length, 1)
      assert.equal(setupResult.workers.starts[0]?.projectPath, setupResult.repo)
      assert.equal(setupResult.workers.starts[0]?.backend, 'dsh')
      assert.match(replies.at(-1) ?? '', new RegExp(setupResult.repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))

      await setupResult.handler(
        privateMessage('/task --backend=codex 演示项目 :: 复核覆盖'),
        sendText,
      )
      assert.equal(setupResult.workers.starts.length, 2)
      assert.equal(setupResult.workers.starts[1]?.backend, 'codex')
      assert.equal(setupResult.workers.starts[1]?.projectPath, setupResult.repo)
    } finally {
      await setupResult.scheduler.stop()
    }
  })
})

test('R3 group project schedules are blocked while ordinary group reminders and thread isolation remain', async () => {
  await withTemp(async (directory) => {
    const setupResult = await setup(directory)
    const replies: string[] = []
    const sendText: SendText = async (_chatId, text) => {
      replies.push(text)
    }
    try {
      for (const text of [
        '/schedule backend=codex 演示项目 daily 09:00 :: 查看项目',
        `/schedule project=${setupResult.repo} daily 10:00 :: 查看项目`,
      ]) {
        await setupResult.handler(groupMessage(text), sendText)
        assert.equal(replies.at(-1), '项目操作请在私聊中使用', text)
        assert.equal(setupResult.resolveCalls(), 0)
      }
      assert.equal((await setupResult.scheduler.list()).length, 0)

      await setupResult.handler(
        groupMessage('/schedule daily 09:00 :: 检查测试'),
        sendText,
      )
      assert.match(replies.at(-1) ?? '', /定时计划已创建/)
      assert.equal(
        (await setupResult.scheduler.list('oc_group', 'omt_a')).length,
        1,
      )

      const legacy = await setupResult.scheduler.create({
        chatId: 'oc_group',
        chatType: 'group',
        threadId: 'omt_a',
        sourceMessageId: 'om_legacy_project_plan',
        backend: 'codex',
        projectPath: SECRET_PATH,
        timezone: 'Asia/Shanghai',
        catchUp: false,
        timing: { kind: 'daily', localTime: '11:00' },
        instruction: '旧群私人项目计划',
      })
      assert.ok(legacy.id)
      await setupResult.handler(groupMessage('/schedules'), sendText)
      assert.doesNotMatch(replies.at(-1) ?? '', /mylulu-secret-project/)
      assert.doesNotMatch(replies.at(-1) ?? '', /旧群私人项目计划/)
      assert.match(replies.at(-1) ?? '', /检查测试/)

      await setupResult.handler(
        groupMessage('/schedule daily 09:00 :: 另一个线程提醒', 'omt_b'),
        sendText,
      )
      assert.equal(
        (await setupResult.scheduler.list('oc_group', 'omt_b')).length,
        1,
      )
    } finally {
      await setupResult.scheduler.stop()
    }
  })
})

test('R3 legacy group project plans pause without execution and direct executor refuses group project work', async () => {
  await withTemp(async (directory) => {
    const workers = new StubWorkers()
    let executed = 0
    const scheduler = new Scheduler({
      store: new ScheduleStore(path.join(directory, 'schedules.json')),
      executor: async (schedule: ScheduleRecord) => {
        executed += 1
        return { status: 'completed', result: schedule.instruction, alreadySent: false }
      },
      defaultTimezone: 'Asia/Shanghai',
      now: () => new Date('2026-12-29T00:00:00.000Z'),
    })
    try {
      const plan = await scheduler.create({
        chatId: 'oc_group',
        chatType: 'group',
        threadId: 'omt_a',
        sourceMessageId: 'om_legacy',
        backend: 'codex',
        projectPath: SECRET_PATH,
        timezone: 'Asia/Shanghai',
        catchUp: true,
        timing: { kind: 'once', localDate: '2026-12-30', localTime: '09:00' },
        instruction: '旧群项目任务',
      })
      await scheduler.start(async () => {})
      await scheduler.waitForIdle()
      const paused = await scheduler.list('oc_group', 'omt_a')
      assert.equal(paused.length, 1)
      assert.equal(paused[0]?.id, plan.id)
      assert.equal(paused[0]?.status, 'paused')
      await scheduler.tick(new Date('2026-12-30T01:00:10.000Z'))
      await scheduler.waitForIdle()
      assert.equal(executed, 0)

      const sent: Array<[string, string]> = []
      const executor = createScheduleExecutor({
        ask: async () => ({ text: 'never', sessionId: 'session' }),
        plainAsk: async () => ({ text: 'never', sessionId: 'session' }),
        sessions: {
          async get() {
            return undefined
          },
          async set() {},
          async clear() {},
        },
        workers,
        conversationQueue: new ConversationQueue(),
      })
      const result = await executor(
        {
          id: 'legacy-executor-plan',
          chatId: 'oc_group',
          chatType: 'group',
          threadId: 'omt_a',
          kind: 'once',
          backend: 'codex',
          instruction: '旧群项目任务',
          projectPath: SECRET_PATH,
          timezone: 'Asia/Shanghai',
          status: 'active',
          catchUp: false,
          createdAt: FIXED_NOW.toISOString(),
          updatedAt: FIXED_NOW.toISOString(),
        },
        async (chatId, text) => {
          sent.push([chatId, text])
        },
      )
      assert.equal(result.status, 'failed')
      assert.match(result.error ?? '', /项目操作请在私聊中使用/)
      assert.equal(workers.starts.length, 0)
      assert.equal(sent.length, 0)
    } finally {
      scheduler.stop()
      await scheduler.waitForIdle()
    }
  })
})

test('R3 legacy group task card/button actions and notifications are suppressed or denied', async () => {
  await withTemp(async (directory) => {
    const task: WorkerTask = {
      id: 'legacy-task',
      chatId: 'oc_group',
      projectPath: SECRET_PATH,
      worktreePath: '/worktrees/legacy-task',
      instruction: '隐私任务描述',
      backend: 'codex',
      status: 'completed',
      result: '私人结果内容',
      createdAt: FIXED_NOW.toISOString(),
      chatType: 'group',
      threadId: 'omt_a',
      sourceMessageId: 'om_legacy',
    }
    const workers = new StubWorkers([task])
    const transportCalls: string[] = []
    const transport: TaskTransport = {
      sendText: async () => {
        transportCalls.push('sendText')
      },
      sendTargetText: async () => {
        transportCalls.push('sendTargetText')
      },
      sendCard: async () => {
        transportCalls.push('sendCard')
        return 'card-1'
      },
      updateCard: async () => {
        transportCalls.push('updateCard')
      },
      sendTaskText: async () => {
        transportCalls.push('sendTaskText')
      },
      sendTaskCard: async (_task, _card: TaskCard) => {
        transportCalls.push('sendTaskCard')
        return 'card-1'
      },
    }
    const actions = new TaskCardActions(workers, transport)
    const response = await actions.handle({
      context: { open_chat_id: 'oc_group', open_message_id: 'om_card' },
      action: {
        value: {
          op: 'result',
          taskId: 'legacy-task',
          chatId: 'oc_group',
          threadId: 'omt_a',
        },
      },
    })
    assert.match(response.toast?.content ?? '', /项目操作请在私聊中使用/)
    assert.equal(transportCalls.length, 0)
    assert.equal(workers.stopCalls.length, 0)
    assert.doesNotMatch(JSON.stringify(response), /mylulu-secret-project|私人结果内容/)

    const stopResponse = await actions.handle({
      context: { open_chat_id: 'oc_group', open_message_id: 'om_card' },
      action: {
        value: {
          op: 'stop',
          taskId: 'legacy-task',
          chatId: 'oc_group',
          threadId: 'omt_a',
        },
      },
    })
    assert.match(stopResponse.toast?.content ?? '', /项目操作请在私聊中使用/)
    assert.equal(workers.stopCalls.length, 0)
    assert.equal(transportCalls.length, 0)

    const notifier = new FeishuTaskNotifier(transport)
    const { result: _result, ...withoutResult } = task
    const running: WorkerTask = { ...withoutResult, status: 'running' }
    assert.equal(await notifier.notifyStarted(running), undefined)
    await notifier.notifyProgress(running)
    await notifier.notifyFinal({ ...task, status: 'completed' as const })
    assert.equal(transportCalls.length, 0)
  })
})

test('R3 group natural-language turns do not expose private projects or skills to the DSH prompt', async () => {
  await withTemp(async (directory) => {
    const setupResult = await setup(directory)
    const replies: string[] = []
    const sendText: SendText = async (_chatId, text) => {
      replies.push(text)
    }
    await setupResult.handler(
      groupMessage('用项目分析技能分析演示项目，顺便查看项目结构'),
      sendText,
    )
    assert.equal(setupResult.workers.starts.length, 0)
    assert.equal(setupResult.prompts.length, 0)
    assert.equal(setupResult.plainPrompts.length, 1)
    const prompt = setupResult.plainPrompts[0] ?? ''
    assert.doesNotMatch(prompt, new RegExp(setupResult.repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    assert.doesNotMatch(prompt, /秘密描述/)
    assert.doesNotMatch(prompt, /project-analysis/)
    assert.match(replies.at(-1) ?? '', /群聊 DSH 回答/)
  })
})
