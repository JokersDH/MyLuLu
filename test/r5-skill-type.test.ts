import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import type { SendText } from '../src/channels/feishu.js'
import { MemoryStore } from '../src/memory/store.js'
import { createDshHandler } from '../src/runtime/bot.js'
import { ConversationQueue } from '../src/runtime/conversation-queue.js'
import { ConversationContextStore } from '../src/runtime/conversation-context.js'
import { Scheduler } from '../src/schedules/scheduler.js'
import { ScheduleStore } from '../src/schedules/store.js'
import { SkillStore, type SkillReadResult } from '../src/skills/store.js'
import { ToolActionLedger, type ToolActionResult } from '../src/tools/action-ledger.js'
import { CoordinatorToolRuntime } from '../src/tools/runtime.js'
import type { WorkerRequest, WorkerTask } from '../src/workers/types.js'

const BUNDLED = fileURLToPath(new URL('../../resources/skills', import.meta.url))
const FIXED_NOW = new Date('2026-12-29T00:00:00.000Z')

async function withTemp(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mylulu-r5-'))
  try {
    await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function writeSkill(root: string, name: string, content: string): Promise<void> {
  const directory = path.join(root, name)
  await mkdir(directory, { recursive: true })
  await writeFile(path.join(directory, 'SKILL.md'), content, 'utf8')
}

class StubWorkers {
  readonly starts: WorkerRequest[] = []
  readonly tasks = new Map<string, WorkerTask>()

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
      ...(request.sourceMessageId ? { sourceMessageId: request.sourceMessageId } : {}),
    }
    this.tasks.set(id, task)
    return { ...task }
  }

  async list(): Promise<WorkerTask[]> {
    return [...this.tasks.values()].map((task) => ({ ...task }))
  }

  async get(id: string): Promise<WorkerTask | undefined> {
    const task = this.tasks.get(id)
    return task ? { ...task } : undefined
  }

  async stop(id: string): Promise<WorkerTask | undefined> {
    const task = this.tasks.get(id)
    if (task) task.status = 'stopped'
    return task ? { ...task } : undefined
  }
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

async function setup(
  directory: string,
  options: { slowSkillName?: string } = {},
) {
  const workers = new StubWorkers()
  const memory = new MemoryStore(directory)
  await memory.initialize()
  const context = new ConversationContextStore(path.join(directory, 'contexts.json'))
  const scheduler = new Scheduler({
    store: new ScheduleStore(path.join(directory, 'schedules.json')),
    executor: async () => ({ status: 'completed', result: 'ok', alreadySent: false }),
    defaultTimezone: 'Asia/Shanghai',
    now: () => FIXED_NOW,
  })
  const root = path.join(directory, 'skills')
  const realSkills = new SkillStore(root)
  const bundledRoot = path.join(directory, 'bundled')
  await mkdir(bundledRoot, { recursive: true })
  // Copy bundled examples by using SkillStore.ensureBundled on the real root.
  await realSkills.ensureBundled(BUNDLED)
  const readStarted = deferred()
  const releaseRead = deferred()
  const skills =
    options.slowSkillName === undefined
      ? realSkills
      : (new Proxy(realSkills, {
          get(target, property) {
            if (property === 'read') {
              return async (name: string): Promise<SkillReadResult> => {
                if (name === options.slowSkillName) {
                  readStarted.resolve()
                  await releaseRead.promise
                }
                return target.read(name)
              }
            }
            const value = Reflect.get(target, property, target)
            return typeof value === 'function' ? value.bind(target) : value
          },
        }) as SkillStore)
  const runtime = new CoordinatorToolRuntime({
    workers,
    schedules: scheduler,
    memory,
    timezone: 'Asia/Shanghai',
    context,
    skills,
    ledger: new ToolActionLedger(path.join(directory, 'tool-actions.json')),
    now: () => FIXED_NOW,
  })
  await runtime.start()
  return {
    runtime,
    workers,
    memory,
    context,
    scheduler,
    skills: realSkills,
    readStarted,
    releaseRead,
  }
}

async function callTurnTool(
  runtime: CoordinatorToolRuntime,
  turn: { env: NodeJS.ProcessEnv; close(): void },
  tool: string,
  args: Record<string, unknown>,
  callId = 'call_r5',
): Promise<ToolActionResult> {
  const response = await fetch(turn.env.MYLULU_TOOL_URL ?? '', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${turn.env.MYLULU_TOOL_TOKEN}`,
    },
    body: JSON.stringify({ tool, args, callId }),
  })
  return (await response.json()) as ToolActionResult
}

test('R5 direct worker_start accepts only project skills and rejects conversation/unknown/blank/untyped skills', async () => {
  await withTemp(async (directory) => {
    const setupResult = await setup(directory)
    try {
      const daily = setupResult.runtime.beginTurn(
        { chatId: 'oc_private', chatType: 'p2p', sourceMessageId: 'om_daily' },
        '用 daily-report 写日报',
      )
      try {
        const rejected = await callTurnTool(setupResult.runtime, daily, 'worker_start', {
          project: '/repo',
          instruction: '写日报',
          skill: 'daily-report',
        })
        assert.equal(rejected.ok, false)
        assert.match(String(rejected.error), /项目|对话型|本轮不能启动任务/)
        assert.equal(setupResult.workers.starts.length, 0)
      } finally {
        daily.close()
      }

      const project = setupResult.runtime.beginTurn(
        { chatId: 'oc_private', chatType: 'p2p', sourceMessageId: 'om_project' },
        '用 project-analysis 分析项目',
      )
      try {
        const accepted = await callTurnTool(setupResult.runtime, project, 'worker_start', {
          project: '/repo',
          instruction: '分析项目结构',
          skill: 'project-analysis',
        })
        assert.equal(accepted.ok, true)
        assert.equal(setupResult.workers.starts.length, 1)
        assert.match(setupResult.workers.starts[0]?.instruction ?? '', /项目结构/)
      } finally {
        project.close()
      }

      const codeReview = setupResult.runtime.beginTurn(
        { chatId: 'oc_private', chatType: 'p2p', sourceMessageId: 'om_review' },
        '用 code-review 检查改动',
      )
      try {
        const accepted = await callTurnTool(setupResult.runtime, codeReview, 'worker_start', {
          project: '/repo',
          instruction: '检查改动',
          skill: 'code-review',
        })
        assert.equal(accepted.ok, true)
        assert.equal(setupResult.workers.starts.length, 2)
      } finally {
        codeReview.close()
      }

      await writeSkill(
        path.join(directory, 'skills'),
        'no-type-skill',
        '# no-type-skill\n用途：缺少类型\n\nNO-TYPE-BODY\n',
      )
      await writeSkill(
        path.join(directory, 'skills'),
        'empty-skill',
        '',
      )
      for (const [name, skillValue] of [
        ['missing-skill', 'missing-skill'],
        ['no-type-skill', 'no-type-skill'],
        ['empty-skill', 'empty-skill'],
        ['blank-skill', '   '],
      ] as const) {
        const turn = setupResult.runtime.beginTurn(
          {
            chatId: 'oc_private',
            chatType: 'p2p',
            sourceMessageId: `om_invalid_${name}`,
          },
          '用技能分析项目',
        )
        try {
          const result = await callTurnTool(setupResult.runtime, turn, 'worker_start', {
            project: '/repo',
            instruction: '分析项目',
            skill: skillValue,
          })
          assert.equal(result.ok, false, name)
        } finally {
          turn.close()
        }
      }
      assert.equal(setupResult.workers.starts.length, 2)
    } finally {
      await setupResult.runtime.close()
    }
  })
})

test('R5 conversation skill constraint persists within a turn even when worker_start omits or swaps the skill name', async () => {
  await withTemp(async (directory) => {
    const setupResult = await setup(directory)
    try {
      const turn = setupResult.runtime.beginTurn(
        { chatId: 'oc_private', chatType: 'p2p', sourceMessageId: 'om_read_first' },
        '用 daily-report 写日报',
      )
      try {
        const read = await callTurnTool(setupResult.runtime, turn, 'skill_read', {
          name: 'daily-report',
        })
        assert.equal(read.ok, true)
        const omitted = await callTurnTool(setupResult.runtime, turn, 'worker_start', {
          project: '/repo',
          instruction: '写日报',
        })
        assert.equal(omitted.ok, false)
        assert.match(String(omitted.error), /不能启动任务/)
        const swapped = await callTurnTool(setupResult.runtime, turn, 'worker_start', {
          project: '/repo',
          instruction: '分析项目',
          skill: 'project-analysis',
        })
        assert.equal(swapped.ok, false)
        assert.equal(setupResult.workers.starts.length, 0)
      } finally {
        turn.close()
      }

      const projectTurn = setupResult.runtime.beginTurn(
        { chatId: 'oc_private', chatType: 'p2p', sourceMessageId: 'om_project_read' },
        '用 project-analysis 分析项目',
      )
      try {
        const read = await callTurnTool(setupResult.runtime, projectTurn, 'skill_read', {
          name: 'project-analysis',
        })
        assert.equal(read.ok, true)
        const accepted = await callTurnTool(setupResult.runtime, projectTurn, 'worker_start', {
          project: '/repo',
          instruction: '分析项目结构',
          skill: 'project-analysis',
        })
        assert.equal(accepted.ok, true)
        assert.equal(setupResult.workers.starts.length, 1)
      } finally {
        projectTurn.close()
      }
    } finally {
      await setupResult.runtime.close()
    }
  })
})

test('R5 concurrent skill_read and worker_start cannot bypass a conversation skill restriction', async () => {
  await withTemp(async (directory) => {
    const setupResult = await setup(directory, { slowSkillName: 'daily-report' })
    try {
      const turn = setupResult.runtime.beginTurn(
        { chatId: 'oc_private', chatType: 'p2p', sourceMessageId: 'om_race' },
        '用 daily-report 写日报',
      )
      try {
        const readPromise = callTurnTool(setupResult.runtime, turn, 'skill_read', {
          name: 'daily-report',
        })
        await setupResult.readStarted.promise
        const startPromise = callTurnTool(setupResult.runtime, turn, 'worker_start', {
          project: '/repo',
          instruction: '写日报',
        })
        setupResult.releaseRead.resolve()
        const [read, started] = await Promise.all([readPromise, startPromise])
        assert.equal(read.ok, true)
        assert.equal(started.ok, false)
        assert.equal(setupResult.workers.starts.length, 0)
      } finally {
        turn.close()
      }
    } finally {
      await setupResult.runtime.close()
    }
  })
})

test('R5 skill hot updates change the next turn decision and do not leak restrictions to later turns', async () => {
  await withTemp(async (directory) => {
    const setupResult = await setup(directory)
    try {
      const root = path.join(directory, 'skills')
      await writeSkill(root, 'mutable-skill', '# mutable-skill\n类型：对话\n用途：可变\n\nMUTABLE-v1\n')
      const first = setupResult.runtime.beginTurn(
        { chatId: 'oc_private', chatType: 'p2p', sourceMessageId: 'om_mut_1' },
        '用 mutable-skill 分析项目',
      )
      try {
        const rejected = await callTurnTool(setupResult.runtime, first, 'worker_start', {
          project: '/repo',
          instruction: '分析项目',
          skill: 'mutable-skill',
        })
        assert.equal(rejected.ok, false)
        assert.equal(setupResult.workers.starts.length, 0)
      } finally {
        first.close()
      }

      await writeSkill(
        root,
        'mutable-skill',
        '# mutable-skill\n类型：项目\n用途：可变\n\nMUTABLE-v2\n',
      )
      const second = setupResult.runtime.beginTurn(
        { chatId: 'oc_private', chatType: 'p2p', sourceMessageId: 'om_mut_2' },
        '用 mutable-skill 分析项目',
      )
      try {
        const accepted = await callTurnTool(setupResult.runtime, second, 'worker_start', {
          project: '/repo',
          instruction: '分析项目',
          skill: 'mutable-skill',
        })
        assert.equal(accepted.ok, true)
        assert.equal(setupResult.workers.starts.length, 1)
        assert.match(setupResult.workers.starts[0]?.instruction ?? '', /MUTABLE-v2/)
      } finally {
        second.close()
      }

      await writeSkill(root, 'mutable-skill', '# mutable-skill\n类型：对话\n用途：可变\n\nMUTABLE-v3\n')
      const third = setupResult.runtime.beginTurn(
        { chatId: 'oc_private', chatType: 'p2p', sourceMessageId: 'om_mut_3' },
        '用 mutable-skill 分析项目',
      )
      try {
        const rejected = await callTurnTool(setupResult.runtime, third, 'worker_start', {
          project: '/repo',
          instruction: '分析项目',
          skill: 'mutable-skill',
        })
        assert.equal(rejected.ok, false)
        assert.equal(setupResult.workers.starts.length, 1)
      } finally {
        third.close()
      }
    } finally {
      await setupResult.runtime.close()
    }
  })
})

test('R5 /skill and natural-language turns enforce skill type and next turn is unrestricted', async () => {
  await withTemp(async (directory) => {
    const setupResult = await setup(directory)
    const sessions = new Map<string, string>()
    const replies: string[] = []
    const sendText: SendText = async (_chatId, text) => {
      replies.push(text)
    }
    let toolMode = ''
    const handler = createDshHandler({
      ask: async (prompt, _sessionId, options) => {
        if (toolMode === 'daily-omit' || toolMode === 'daily-swap') {
          const args =
            toolMode === 'daily-omit'
              ? { project: '/repo', instruction: '写日报' }
              : { project: '/repo', instruction: '写日报', skill: 'project-analysis' }
          const result = await callTurnTool(
            setupResult.runtime,
            {
              env: options?.env ?? {},
              close: () => {},
            },
            'worker_start',
            args,
          )
          return {
            text: result.ok ? `工具成功:${String(result.taskId)}` : `工具拒绝:${String(result.error)}`,
            sessionId: 'session-r5',
          }
        }
        if (toolMode === 'project') {
          const result = await callTurnTool(
            setupResult.runtime,
            {
              env: options?.env ?? {},
              close: () => {},
            },
            'worker_start',
            { project: '/repo', instruction: prompt.includes('分析') ? '分析项目' : '分析项目', skill: 'project-analysis' },
          )
          return {
            text: result.ok ? `工具成功:${String(result.taskId)}` : `工具拒绝:${String(result.error)}`,
            sessionId: 'session-r5',
          }
        }
        return { text: '日报：今日完成测试与文档整理。', sessionId: 'session-r5' }
      },
      sessions: {
        async get(key) {
          return sessions.get(key)
        },
        async set(key, value) {
          sessions.set(key, value)
        },
        async clear(key) {
          sessions.delete(key)
        },
      },
      memory: setupResult.memory,
      skills: setupResult.skills,
      workers: setupResult.workers,
      toolRuntime: setupResult.runtime,
      conversationContext: setupResult.context,
      conversationQueue: new ConversationQueue(),
    })
    try {
      toolMode = 'daily-omit'
      await handler(
        { chatId: 'oc_private', messageId: 'om_skill_1', text: '/skill daily-report 帮我写今天的日报' },
        sendText,
      )
      assert.match(replies.at(-1) ?? '', /工具拒绝/)
      assert.equal(setupResult.workers.starts.length, 0)

      toolMode = 'daily-swap'
      await handler(
        { chatId: 'oc_private', messageId: 'om_skill_2', text: '/skill daily-report 帮我写今天的日报' },
        sendText,
      )
      assert.match(replies.at(-1) ?? '', /工具拒绝/)
      assert.equal(setupResult.workers.starts.length, 0)

      toolMode = ''
      await handler(
        { chatId: 'oc_private', messageId: 'om_skill_text', text: '/skill daily-report 帮我写今天的日报' },
        sendText,
      )
      assert.match(replies.at(-1) ?? '', /日报：今日完成/)
      assert.equal(setupResult.workers.starts.length, 0)

      toolMode = 'project'
      await handler(
        { chatId: 'oc_private', messageId: 'om_skill_next', text: '用 project-analysis 分析这个项目' },
        sendText,
      )
      assert.match(replies.at(-1) ?? '', /工具成功:task-1/)
      assert.equal(setupResult.workers.starts.length, 1)
    } finally {
      await setupResult.runtime.close()
    }
  })
})
