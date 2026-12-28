import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import type { Ask } from '../src/agents/dsh/index.js'
import type { Incoming, SendText } from '../src/channels/feishu.js'
import { MemoryStore } from '../src/memory/store.js'
import { createDshHandler } from '../src/runtime/bot.js'
import type { Sessions } from '../src/runtime/session.js'

function incoming(text: string): Incoming {
  return { chatId: 'oc_memory', messageId: `om_${Math.random()}`, text }
}

function sessions(values = new Map<string, string>()): Sessions {
  return {
    async get(chatId) {
      return values.get(chatId)
    },
    async set(chatId, sessionId) {
      values.set(chatId, sessionId)
    },
    async clear(chatId) {
      values.delete(chatId)
    },
  }
}

async function withTemp(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mylulu-runtime-memory-'))
  try {
    await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

test('memory commands persist, display, forget and survive a runtime restart without calling DSH', async () => {
  await withTemp(async (directory) => {
    const prompts: string[] = []
    const replies: string[] = []
    const sendText: SendText = async (_chatId, text) => {
      replies.push(text)
    }
    const ask: Ask = async (text) => {
      prompts.push(text)
      return { text: `回复:${text.split('\n').at(-1)}`, sessionId: 'session-memory' }
    }
    const oldStore = new MemoryStore(directory)
    await oldStore.initialize()
    const oldHandler = createDshHandler({ ask, sessions: sessions(), memory: oldStore })

    await oldHandler(incoming('/remember 我喜欢喝乌龙茶，不加糖'), sendText)
    assert.equal(prompts.length, 0)
    assert.match(replies.at(-1) ?? '', /已记住/)
    assert.match(await readFile(path.join(directory, 'MEMORY.md'), 'utf8'), /乌龙茶/)

    await oldHandler(incoming('/new'), sendText)
    assert.match(replies.at(-1) ?? '', /已开启新对话/)
    assert.equal(prompts.length, 0)
    assert.match(await readFile(path.join(directory, 'MEMORY.md'), 'utf8'), /乌龙茶/)

    const newStore = new MemoryStore(directory)
    await newStore.initialize()
    const newHandler = createDshHandler({ ask, sessions: sessions(), memory: newStore })
    await newHandler(incoming('给我一个喝茶建议'), sendText)
    assert.equal(prompts.length, 1)
    assert.match(prompts[0] ?? '', /乌龙茶/)
    assert.match(prompts[0] ?? '', /MyLuLu/)
    assert.ok(prompts[0]?.endsWith('给我一个喝茶建议'))

    await newHandler(incoming('/memory'), sendText)
    assert.match(replies.at(-1) ?? '', /乌龙茶/)
    assert.equal(prompts.length, 1)

    await newHandler(incoming('/forget 我喜欢喝乌龙茶，不加糖'), sendText)
    assert.match(replies.at(-1) ?? '', /已忘记/)
    await newHandler(incoming('继续聊'), sendText)
    assert.equal(prompts.length, 2)
    assert.doesNotMatch(prompts[1] ?? '', /乌龙茶/)
  })
})

test('loads fresh SOUL.md and MEMORY.md on every DSH call', async () => {
  await withTemp(async (directory) => {
    const store = new MemoryStore(directory)
    await store.initialize()
    const prompts: string[] = []
    const handler = createDshHandler({
      memory: store,
      sessions: sessions(),
      ask: async (text) => {
        prompts.push(text)
        return { text: '好', sessionId: 'session-memory' }
      },
    })
    const sendText: SendText = async () => {}

    await handler(incoming('第一轮'), sendText)
    assert.match(prompts[0] ?? '', /MyLuLu/)

    await writeFile(path.join(directory, 'SOUL.md'), '新的 SOUL 内容', 'utf8')
    await writeFile(path.join(directory, 'MEMORY.md'), '新的 MEMORY 内容', 'utf8')
    await handler(incoming('第二轮'), sendText)

    assert.match(prompts[1] ?? '', /新的 SOUL 内容/)
    assert.match(prompts[1] ?? '', /新的 MEMORY 内容/)
    assert.doesNotMatch(prompts[1] ?? '', /MyLuLu/)
  })
})

test('returns usage for missing /remember or /forget content and does not call DSH', async () => {
  await withTemp(async (directory) => {
    const store = new MemoryStore(directory)
    await store.initialize()
    let asked = 0
    const handler = createDshHandler({
      memory: store,
      sessions: sessions(),
      ask: async () => {
        asked += 1
        return { text: '不应调用', sessionId: 'session-memory' }
      },
    })
    const replies: string[] = []

    await handler(incoming('/remember'), async (_chat, text) => {
      replies.push(text)
    })
    await handler(incoming('/forget   '), async (_chat, text) => {
      replies.push(text)
    })

    assert.equal(asked, 0)
    assert.match(replies[0] ?? '', /用法：\/remember/)
    assert.match(replies[1] ?? '', /用法：\/forget/)
  })
})
