import assert from 'node:assert/strict'
import test from 'node:test'

import type { Incoming } from '../src/channels/feishu.js'
import { createDshHandler } from '../src/runtime/bot.js'
import type { WorkerManager, WorkerRequest } from '../src/workers/types.js'

function baseDeps(overrides: Record<string, unknown> = {}) {
  return {
    ask: async (text: string) => ({ text: `答:${text}`, sessionId: 'session-one' }),
    sessions: {
      async get() {
        return undefined
      },
      async set() {},
      async clear() {},
    },
    ...overrides,
  }
}

test('DSH turns receive attachment local paths and never write chat attachments into a project', async () => {
  const prompts: string[] = []
  const handler = createDshHandler({
    ...baseDeps({
      ask: async (text: string) => {
        prompts.push(text)
        return { text: '已读取附件', sessionId: 'session-one' }
      },
    }),
  })
  const sent: string[] = []
  const incoming: Incoming = {
    chatId: 'oc_one',
    messageId: 'om_attach',
    text: '请读取这个文本文件并回答',
    attachments: [
      {
        kind: 'file',
        path: '/Users/example/.mylulu/inbox/om_attach/notes.txt',
        fileName: 'notes.txt',
        size: 12,
      },
    ],
  }

  await handler(incoming, async (_chatId, text) => {
    sent.push(text)
  })

  assert.equal(prompts.length, 1)
  assert.match(prompts[0] ?? '', /请读取这个文本文件并回答/)
  assert.match(prompts[0] ?? '', /\/Users\/example\/\.mylulu\/inbox\/om_attach\/notes\.txt/)
  assert.match(prompts[0] ?? '', /不在项目仓库/)
  assert.equal(sent.at(-1), '已读取附件')
})

test('a recent attachment is added to the next Worker task and consumed once', async () => {
  const startCalls: WorkerRequest[] = []
  const workers: WorkerManager = {
    async start(request) {
      startCalls.push(request)
      return {
        id: `task-${startCalls.length}`,
        chatId: request.chatId,
        projectPath: request.projectPath,
        worktreePath: `/worktrees/task-${startCalls.length}`,
        instruction: request.instruction,
        backend: request.backend ?? 'codex',
        status: 'running',
        createdAt: '2026-12-30T01:00:00.000Z',
      }
    },
    async list() {
      return []
    },
    async get() {
      return undefined
    },
    async stop() {
      return undefined
    },
  }
  let askCalls = 0
  const handler = createDshHandler({
    ...baseDeps({
      ask: async (text: string) => {
        askCalls += 1
        return { text: `答:${text}`, sessionId: 'session-one' }
      },
    }),
    workers,
  })
  const sent: string[] = []
  const sendText = async (_chatId: string, text: string): Promise<void> => {
    sent.push(text)
  }

  await handler(
    {
      chatId: 'oc_one',
      messageId: 'om_attach',
      text: '请查看我发送的附件。',
      attachments: [
        {
          kind: 'file',
          path: '/Users/example/.mylulu/inbox/om_attach/spec.md',
          fileName: 'spec.md',
          size: 42,
        },
      ],
    },
    sendText,
  )
  assert.equal(askCalls, 1)

  await handler(
    { chatId: 'oc_one', messageId: 'om_task_1', text: '/task /repo :: 根据附件实现功能' },
    sendText,
  )
  assert.equal(startCalls.length, 1)
  assert.match(startCalls[0]?.instruction ?? '', /根据附件实现功能/)
  assert.match(startCalls[0]?.instruction ?? '', /\/Users\/example\/\.mylulu\/inbox\/om_attach\/spec\.md/)
  assert.match(sent.at(-1) ?? '', /任务已启动/)

  await handler(
    { chatId: 'oc_one', messageId: 'om_task_2', text: '/task /repo :: 第二个独立任务' },
    sendText,
  )
  assert.equal(startCalls.length, 2)
  assert.equal(startCalls[1]?.instruction, '第二个独立任务')
  assert.doesNotMatch(startCalls[1]?.instruction ?? '', /spec\.md/)
})
