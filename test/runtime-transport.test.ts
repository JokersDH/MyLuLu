import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'

import type {
  ChannelLogger,
  FeishuChannel,
} from '../src/channels/feishu.js'
import type { FeishuCredentials } from '../src/config.js'
import {
  runChannel,
  type AsyncIncomingHandler,
  type ChannelFactory,
  type SignalSource,
} from '../src/index.js'
import type { TaskTransport } from '../src/runtime/task-card.js'
import type { WorkerTask } from '../src/workers/types.js'

const credentials: FeishuCredentials = {
  appId: 'cli_0123456789abcdef',
  appSecret: 'test-only',
}

const logger: ChannelLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
}

test('runChannel routes group-targeted text and tasks to the original thread and private text to the chat', async () => {
  const direct: Array<[string, string]> = []
  const replies: Array<{
    messageId: string
    text: string
    replyInThread: boolean
  }> = []
  const signals = new EventEmitter() as EventEmitter & SignalSource
  let resolveAttached!: (transport: TaskTransport) => void
  const attached = new Promise<TaskTransport>((resolve) => {
    resolveAttached = resolve
  })
  const channel: FeishuChannel = {
    sendText: async (chatId, text) => {
      direct.push([chatId, text])
    },
    replyText: async (messageId, text, replyInThread) => {
      replies.push({ messageId, text, replyInThread })
    },
    start: async () => {},
    close: () => {},
  }
  const channelFactory: ChannelFactory = () => channel
  const handler: AsyncIncomingHandler = async () => {}
  handler.attachTransport = async (transport) => {
    resolveAttached(transport)
  }

  const running = runChannel(
    credentials,
    handler,
    'dsh',
    logger,
    channelFactory,
    signals,
  )
  const transport = await attached
  try {
    assert.ok(transport.sendTargetText, 'transport must expose target-aware text delivery')
    await transport.sendTargetText(
      {
        chatId: 'oc_group',
        chatType: 'group',
        threadId: 'omt_a',
        sourceMessageId: 'om_schedule_command',
      },
      '线程结果',
    )
    await transport.sendTargetText(
      { chatId: 'oc_group', chatType: 'group' },
      '群主聊天结果',
    )
    await transport.sendTargetText({ chatId: 'oc_private' }, '私聊结果')
    assert.ok(transport.sendTaskText, 'transport must keep task text delivery')
    const task: WorkerTask = {
      id: 'task-thread',
      chatId: 'oc_group',
      projectPath: '/repo',
      worktreePath: '/worktrees/task-thread',
      instruction: '线程任务',
      backend: 'dsh',
      chatType: 'group',
      threadId: 'omt_a',
      sourceMessageId: 'om_task_command',
      status: 'completed',
      createdAt: '2026-12-30T01:00:00.000Z',
    }
    await transport.sendTaskText(task, '任务结果')
  } finally {
    signals.emit('SIGTERM')
    await running
  }

  assert.deepEqual(replies, [
    {
      messageId: 'om_schedule_command',
      text: '线程结果',
      replyInThread: true,
    },
    {
      messageId: 'om_task_command',
      text: '任务结果',
      replyInThread: true,
    },
  ])
  assert.deepEqual(direct, [
    ['oc_group', '群主聊天结果'],
    ['oc_private', '私聊结果'],
  ])
})
