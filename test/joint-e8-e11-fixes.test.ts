import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

import { MemoryStore } from '../src/memory/store.js'
import { ProjectStore } from '../src/projects/registry.js'
import { createDshHandler } from '../src/runtime/bot.js'
import { ConversationQueue } from '../src/runtime/conversation-queue.js'
import { ConversationContextStore } from '../src/runtime/conversation-context.js'
import { Scheduler } from '../src/schedules/scheduler.js'
import { ScheduleStore } from '../src/schedules/store.js'
import { SkillStore } from '../src/skills/store.js'
import { ToolActionLedger, type ToolActionResult } from '../src/tools/action-ledger.js'
import { CoordinatorToolRuntime } from '../src/tools/runtime.js'
import { WorkerDispatcher } from '../src/workers/dispatcher.js'
import { TaskStore } from '../src/workers/store.js'
import type { WorkerBackend, WorkerTask } from '../src/workers/types.js'

const execFileAsync = promisify(execFile)
const BUNDLED = fileURLToPath(new URL('../../resources/skills', import.meta.url))
const FIXED_NOW = new Date('2026-12-29T00:00:00.000Z')

async function withTemp(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mylulu-joint-'))
  try {
    await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function initRepo(directory: string): Promise<string> {
  await mkdir(path.join(directory, 'test'), { recursive: true })
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'MyLuLu Test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'MyLuLu Test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
    GIT_TERMINAL_PROMPT: '0',
  }
  await writeFile(path.join(directory, 'package.json'), JSON.stringify({ scripts: { test: 'node test/demo.test.js' } }), 'utf8')
  await writeFile(path.join(directory, 'test/demo.test.js'), "console.log('TEST_ENTRY_OK')\n", 'utf8')
  await execFileAsync('git', ['init', '-q', directory], { env })
  await execFileAsync('git', ['-C', directory, 'add', 'package.json', 'test/demo.test.js'], { env })
  await execFileAsync('git', ['-C', directory, 'commit', '-q', '-m', 'base'], { env })
  const { stdout } = await execFileAsync('git', ['-C', directory, 'rev-parse', 'HEAD'], { env })
  return stdout.trim()
}

async function callTool(
  runtime: CoordinatorToolRuntime,
  turn: { env: NodeJS.ProcessEnv; close(): void },
  tool: string,
  args: Record<string, unknown>,
  callId = 'call_joint',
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

test('E8-E11 fixed seven-step offline joint flow: registry, skill delegation, status, explicit backend, schedule and /new reset', { timeout: 20_000 }, async () => {
  await withTemp(async (directory) => {
    const rawRepo = path.join(directory, 'demo')
    const baseCommit = await initRepo(rawRepo)
    const repo = await realpath(rawRepo)
    const projects = new ProjectStore(path.join(directory, 'projects.json'))
    await projects.add({
      name: 'demo',
      path: repo,
      defaultBackend: 'dsh',
      description: '临时联合验收仓库',
    })
    await projects.addAlias('demo', '演示项目')
    const skills = new SkillStore(path.join(directory, 'skills'))
    await skills.ensureBundled(BUNDLED)
    const memory = new MemoryStore(directory)
    await memory.initialize()
    await memory.remember('联合验收私人偏好')
    const context = new ConversationContextStore(path.join(directory, 'contexts.json'))
    const scheduler = new Scheduler({
      store: new ScheduleStore(path.join(directory, 'schedules.json')),
      executor: async () => ({ status: 'completed', result: 'ok', alreadySent: false }),
      defaultTimezone: 'Asia/Shanghai',
      now: () => FIXED_NOW,
    })
    const worktreeRoot = path.join(directory, 'worktrees')
    const backendCalls: Array<{ backend: string; projectPath: string; worktreePath: string; instruction: string }> = []
    const makeBackend = (name: 'codex' | 'dsh'): WorkerBackend => ({
      name,
      async start(spec) {
        backendCalls.push({
          backend: name,
          projectPath: spec.projectPath,
          worktreePath: spec.worktreePath,
          instruction: spec.instruction,
        })
        return {
          stop() {},
          async wait() {
            const entry = await readFile(path.join(spec.worktreePath, 'test/demo.test.js'), 'utf8')
            return { result: `TEST_ENTRY_OK test/demo.test.js ${entry.includes('TEST_ENTRY_OK') ? 'VERIFIED' : 'MISSING'}` }
          },
        }
      },
    })
    const dispatcher = new WorkerDispatcher({
      taskStore: new TaskStore(path.join(directory, 'tasks.json')),
      worktreeRoot,
      backends: [makeBackend('dsh'), makeBackend('codex')],
      progressDelayMs: 0,
    })
    await dispatcher.initialize()
    const runtime = new CoordinatorToolRuntime({
      workers: dispatcher,
      schedules: scheduler,
      memory,
      timezone: 'Asia/Shanghai',
      context,
      ledger: new ToolActionLedger(path.join(directory, 'tool-actions.json')),
      projects,
      skills,
      now: () => FIXED_NOW,
    })
    await runtime.start()
    const sessions = new Map<string, string>()
    const replies: string[] = []
    const handler = createDshHandler({
      ask: async () => ({ text: 'DSH', sessionId: 'session-joint' }),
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
      workers: dispatcher,
      projects,
      skills,
      schedules: scheduler,
      scheduleTimezone: 'Asia/Shanghai',
      toolRuntime: runtime,
      conversationContext: context,
      conversationQueue: new ConversationQueue(),
    })
    const sendText = async (_chatId: string, text: string) => {
      replies.push(text)
    }
    try {
      // 1: registry and skill discovery are persisted/available once.
      assert.equal((await projects.list()).length, 1)
      assert.equal((await projects.get('演示项目'))?.name, 'demo')
      const skillList = await skills.list()
      assert.ok(skillList.some((item) => item.name === 'project-analysis'))
      assert.ok(skillList.some((item) => item.name === 'daily-report'))

      // 2: explanation/negative request does not create a task.
      const explanationTurn = runtime.beginTurn(
        { chatId: 'oc_private', chatType: 'p2p', sourceMessageId: 'om_joint_2' },
        '先说说怎么分析演示项目，暂时别执行',
      )
      try {
        const explanation = await callTool(runtime, explanationTurn, 'worker_start', {
          project: '演示项目',
          instruction: '分析演示项目',
          skill: 'project-analysis',
        })
        assert.equal(explanation.ok, false)
        assert.equal(backendCalls.length, 0)
      } finally {
        explanationTurn.close()
      }

      // 3: explicit skill delegation creates exactly one DSH task with the committed base.
      const analysisTurn = runtime.beginTurn(
        { chatId: 'oc_private', chatType: 'p2p', sourceMessageId: 'om_joint_3' },
        '用 project-analysis 分析演示项目，列出测试入口',
      )
      let firstTaskId = ''
      try {
        const analysis = await callTool(runtime, analysisTurn, 'worker_start', {
          project: '演示项目',
          instruction: '分析演示项目，列出测试入口',
          skill: 'project-analysis',
        })
        assert.equal(analysis.ok, true)
        assert.equal(analysis.backend, 'dsh')
        firstTaskId = String(analysis.taskId)
        assert.equal(backendCalls.length, 1)
        assert.equal(backendCalls[0]?.projectPath, repo)
        assert.match(backendCalls[0]?.instruction ?? '', /项目结构/)
        assert.match(backendCalls[0]?.instruction ?? '', /列出测试入口/)
        const finished = await dispatcher.waitForCompletion(firstTaskId)
        assert.equal(finished?.baseCommit, baseCommit)
        assert.equal(finished?.status, 'completed')
        assert.match(finished?.result ?? '', /TEST_ENTRY_OK/)
        const worktreeEntry = await readFile(path.join(finished?.worktreePath ?? '', 'test/demo.test.js'), 'utf8')
        assert.match(worktreeEntry, /TEST_ENTRY_OK/)
      } finally {
        analysisTurn.close()
      }

      // 4: status/result reference the task without starting another one.
      const statusTurn = runtime.beginTurn(
        { chatId: 'oc_private', chatType: 'p2p', sourceMessageId: 'om_joint_4a' },
        '进度怎么样',
      )
      try {
        const status = await callTool(runtime, statusTurn, 'worker_status', {})
        assert.equal(status.ok, true)
        assert.equal((status.task as { id: string }).id, firstTaskId)
      } finally {
        statusTurn.close()
      }
      const resultTurn = runtime.beginTurn(
        { chatId: 'oc_private', chatType: 'p2p', sourceMessageId: 'om_joint_4b' },
        '完成后把结果发我',
      )
      try {
        const result = await callTool(runtime, resultTurn, 'worker_result', {})
        assert.equal(result.ok, true)
        assert.equal((result.task as { id: string }).id, firstTaskId)
        assert.equal((result.task as { status: string }).status, 'completed')
        assert.equal(backendCalls.length, 1)
      } finally {
        resultTurn.close()
      }

      // 5: explicit Codex reuses the current project and creates an independent worktree.
      const codexTurn = runtime.beginTurn(
        { chatId: 'oc_private', chatType: 'p2p', sourceMessageId: 'om_joint_5' },
        '再用 Codex 给这个项目增加一个边界测试',
      )
      let secondTaskId = ''
      try {
        const codex = await callTool(runtime, codexTurn, 'worker_start', {
          backend: 'codex',
          instruction: '增加一个边界测试',
        })
        assert.equal(codex.ok, true)
        assert.equal(codex.backend, 'codex')
        secondTaskId = String(codex.taskId)
        assert.notEqual(secondTaskId, firstTaskId)
        assert.equal(backendCalls.length, 2)
        assert.equal(backendCalls[1]?.backend, 'codex')
        assert.equal(backendCalls[1]?.projectPath, repo)
        const finished = await dispatcher.waitForCompletion(secondTaskId)
        assert.equal(finished?.baseCommit, baseCommit)
        assert.notEqual(finished?.worktreePath, backendCalls[0]?.worktreePath)
        assert.equal(await readFile(path.join(repo, 'test/demo.test.js'), 'utf8'), "console.log('TEST_ENTRY_OK')\n")
      } finally {
        codexTurn.close()
      }

      // 6: daily reminder is created once and listed in the same conversation.
      const reminderTurn = runtime.beginTurn(
        { chatId: 'oc_private', chatType: 'p2p', sourceMessageId: 'om_joint_6a' },
        '每天九点提醒我检查演示项目',
      )
      try {
        const reminder = await callTool(runtime, reminderTurn, 'schedule_create', {
          kind: 'daily',
          localTime: '09:00',
          instruction: '检查演示项目',
        })
        assert.equal(reminder.ok, true)
        assert.equal(reminder.kind, 'daily')
        assert.equal((await scheduler.list()).length, 1)
      } finally {
        reminderTurn.close()
      }
      const listTurn = runtime.beginTurn(
        { chatId: 'oc_private', chatType: 'p2p', sourceMessageId: 'om_joint_6b' },
        '我设了哪些提醒',
      )
      try {
        const list = await callTool(runtime, listTurn, 'schedule_list', {})
        assert.equal(list.count, 1)
      } finally {
        listTurn.close()
      }

      // 7: /new clears the project/task reference; anaphoric request cannot start or stop a task.
      await handler(
        { chatId: 'oc_private', messageId: 'om_joint_7_new', text: '/new' },
        sendText,
      )
      assert.equal(replies.at(-1), '已开启新对话')
      const afterNewTurn = runtime.beginTurn(
        { chatId: 'oc_private', chatType: 'p2p', sourceMessageId: 'om_joint_7' },
        '继续处理那个项目',
      )
      try {
        const noProject = await callTool(runtime, afterNewTurn, 'worker_start', {
          instruction: '继续处理那个项目',
        })
        assert.equal(noProject.ok, false)
        assert.equal(noProject.clarify, true)
        assert.equal(backendCalls.length, 2)
      } finally {
        afterNewTurn.close()
      }
      const fuzzyStopTurn = runtime.beginTurn(
        { chatId: 'oc_private', chatType: 'p2p', sourceMessageId: 'om_joint_7_stop' },
        '停掉刚才那个任务',
      )
      try {
        const fuzzyStop = await callTool(runtime, fuzzyStopTurn, 'worker_stop', {})
        assert.equal(fuzzyStop.ok, false)
        assert.equal(fuzzyStop.clarify, true)
      } finally {
        fuzzyStopTurn.close()
      }
      assert.equal((await projects.get('demo'))?.name, 'demo')
      assert.match((await memory.loadContext()).memory, /联合验收私人偏好/)
      assert.equal((await scheduler.list()).length, 1)
    } finally {
      await runtime.close()
      await dispatcher.shutdown()
      scheduler.stop()
      await scheduler.waitForIdle()
    }
  })
})
