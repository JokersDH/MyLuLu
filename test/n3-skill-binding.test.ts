import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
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
import { SkillStore } from '../src/skills/store.js'
import { ToolActionLedger, type ToolActionResult } from '../src/tools/action-ledger.js'
import { CoordinatorToolRuntime } from '../src/tools/runtime.js'
import type { WorkerRequest, WorkerTask } from '../src/workers/types.js'

const BUNDLED = fileURLToPath(new URL('../../resources/skills', import.meta.url))
const FIXED_NOW = new Date('2026-12-29T00:00:00.000Z')

async function withTemp(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mylulu-n3-skill-'))
  try {
    await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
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
    }
    this.tasks.set(id, task)
    return { ...task }
  }

  async list() {
    return [...this.tasks.values()].map((task) => ({ ...task }))
  }

  async get(id: string) {
    const task = this.tasks.get(id)
    return task ? { ...task } : undefined
  }

  async stop(id: string) {
    const task = this.tasks.get(id)
    if (task) task.status = 'stopped'
    return task ? { ...task } : undefined
  }
}

async function callTool(
  runtime: CoordinatorToolRuntime,
  turn: { env: NodeJS.ProcessEnv; close(): void },
  tool: string,
  args: Record<string, unknown>,
): Promise<ToolActionResult> {
  const response = await fetch(turn.env.MYLULU_TOOL_URL ?? '', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${turn.env.MYLULU_TOOL_TOKEN}`,
    },
    body: JSON.stringify({ tool, args, callId: 'call_n3_skill' }),
  })
  return (await response.json()) as ToolActionResult
}

test('N3 explicit natural-language skill binds before tool calls, including aliases and conflicting model parameters', async () => {
  await withTemp(async (directory) => {
    const workers = new StubWorkers()
    const memory = new MemoryStore(directory)
    await memory.initialize()
    const skills = new SkillStore(path.join(directory, 'skills'))
    await skills.ensureBundled(BUNDLED)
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
      skills,
      ledger: new ToolActionLedger(path.join(directory, 'tool-actions.json')),
      now: () => FIXED_NOW,
    })
    await runtime.start()
    const sessions = new Map<string, string>()
    let mode = 'omit'
    const replies: string[] = []
    const sendText: SendText = async (_chatId, text) => {
      replies.push(text)
    }
    const handler = createDshHandler({
      ask: async (_prompt, _sessionId, options) => {
        const turn = { env: options?.env ?? {}, close: () => {} }
        if (mode === 'omit') {
          const result = await callTool(runtime, turn, 'worker_start', {
            project: '/repo',
            instruction: '写日报',
          })
          return { text: result.ok ? '工具成功' : `工具拒绝:${String(result.error)}`, sessionId: 'session-n3-skill' }
        }
        if (mode === 'conflict-project') {
          const result = await callTool(runtime, turn, 'worker_start', {
            project: '/repo',
            instruction: '写日报',
            skill: 'project-analysis',
          })
          return { text: result.ok ? '工具成功' : `工具拒绝:${String(result.error)}`, sessionId: 'session-n3-skill' }
        }
        if (mode === 'conflict-skill') {
          const result = await callTool(runtime, turn, 'worker_start', {
            project: '/repo',
            instruction: '分析项目',
            skill: 'daily-report',
          })
          return { text: result.ok ? '工具成功' : `工具拒绝:${String(result.error)}`, sessionId: 'session-n3-skill' }
        }
        if (mode === 'no-skill') {
          const result = await callTool(runtime, turn, 'worker_start', {
            project: '/repo',
            instruction: '补一个测试',
          })
          return { text: result.ok ? '工具成功' : `工具拒绝:${String(result.error)}`, sessionId: 'session-n3-skill' }
        }
        return { text: '纯文字回答', sessionId: 'session-n3-skill' }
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
      memory,
      skills,
      workers,
      toolRuntime: runtime,
      conversationContext: context,
      conversationQueue: new ConversationQueue(),
    })
    try {
      // Explicit English name with a model proposal that omitted the skill.
      mode = 'omit'
      await handler(
        { chatId: 'oc_private', messageId: 'om_skill_name', text: '用 daily-report 整理今天的日报' },
        sendText,
      )
      assert.match(replies.at(-1) ?? '', /工具拒绝/)
      assert.equal(workers.starts.length, 0)

      // Chinese alias selects the same conversation skill before any skill_read.
      await handler(
        { chatId: 'oc_private', messageId: 'om_skill_alias', text: '用日报技能总结今天的工作' },
        sendText,
      )
      assert.match(replies.at(-1) ?? '', /工具拒绝/)
      assert.equal(workers.starts.length, 0)

      // Conversation skill cannot be swapped for a project skill in the proposal.
      mode = 'conflict-project'
      await handler(
        { chatId: 'oc_private', messageId: 'om_skill_conflict', text: '用 daily-report 整理今天的日报' },
        sendText,
      )
      assert.match(replies.at(-1) ?? '', /工具拒绝/)
      assert.equal(workers.starts.length, 0)

      // Explicit project skill is auto-bound when the model omits it.
      mode = 'omit'
      await handler(
        { chatId: 'oc_private', messageId: 'om_skill_project_omit', text: '用 project-analysis 分析项目结构' },
        sendText,
      )
      assert.match(replies.at(-1) ?? '', /工具成功/)
      assert.equal(workers.starts.length, 1)
      assert.match(workers.starts[0]?.instruction ?? '', /项目结构/)
      assert.match(workers.starts[0]?.instruction ?? '', /<skill name="project-analysis">/)

      // Explicit project skill rejects a conflicting conversation skill.
      mode = 'conflict-skill'
      await handler(
        { chatId: 'oc_private', messageId: 'om_skill_project_conflict', text: '用 project-analysis 再分析一次' },
        sendText,
      )
      assert.match(replies.at(-1) ?? '', /工具拒绝/)
      assert.equal(workers.starts.length, 1)

      // Ordinary explicit development request with no skill remains allowed.
      mode = 'no-skill'
      await handler(
        { chatId: 'oc_private', messageId: 'om_skill_none', text: '给演示项目补一个测试' },
        sendText,
      )
      assert.match(replies.at(-1) ?? '', /工具成功/)
      assert.equal(workers.starts.length, 2)
    } finally {
      await runtime.close()
      scheduler.stop()
      await scheduler.waitForIdle()
    }
  })
})
