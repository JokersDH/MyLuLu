import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  MAX_MEMORY_CHARS,
  MAX_SOUL_CHARS,
  MEMORY_DIRECTORY,
  MemoryStore,
  buildDshPrompt,
  formatMemoryReply,
} from '../src/memory/store.js'

async function withTemp(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mylulu-memory-'))
  try {
    await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

test('initializes SOUL.md, MEMORY.md and memory/ without overwriting existing files', async () => {
  await withTemp(async (directory) => {
    const root = path.join(directory, 'bot-home')
    const soul = path.join(root, 'SOUL.md')
    const memory = path.join(root, 'MEMORY.md')
    const store = new MemoryStore(root)

    await store.initialize()

    assert.match(await readFile(soul, 'utf8'), /MyLuLu/)
    assert.equal((await stat(memory)).isFile(), true)
    assert.equal((await stat(path.join(root, MEMORY_DIRECTORY))).isDirectory(), true)

    await writeFile(soul, '自定义人格', 'utf8')
    await writeFile(memory, '# 长期记忆\n\n- 已有记忆\n', 'utf8')
    await store.initialize()

    assert.equal(await readFile(soul, 'utf8'), '自定义人格')
    assert.match(await readFile(memory, 'utf8'), /已有记忆/)
  })
})

test('remembers and forgets entries in MEMORY.md and persists them across store instances', async () => {
  await withTemp(async (directory) => {
    const root = path.join(directory, 'bot-home')
    const store = new MemoryStore(root)
    await store.initialize()

    assert.equal(await store.remember('  我喜欢 喝  乌龙茶 \n无糖 '), 'added')
    assert.equal(await store.remember('我喜欢 喝 乌龙茶 无糖'), 'existing')
    assert.equal(await store.remember('   '), 'empty')

    const memory = await readFile(path.join(root, 'MEMORY.md'), 'utf8')
    assert.match(memory, /^- 我喜欢 喝 乌龙茶 无糖$/m)

    const restarted = new MemoryStore(root)
    await restarted.initialize()
    assert.match((await restarted.loadContext()).memory, /我喜欢 喝 乌龙茶 无糖/)
    assert.equal(await restarted.forget('不存在的记忆'), false)
    assert.equal(await restarted.forget('我喜欢 喝 乌龙茶 无糖'), true)
    assert.equal(await restarted.forget('我喜欢 喝 乌龙茶 无糖'), false)
    assert.doesNotMatch(await readFile(path.join(root, 'MEMORY.md'), 'utf8'), /乌龙茶/)
    assert.deepEqual(
      (await readdir(root)).filter((name) => name.endsWith('.tmp')),
      [],
    )
  })
})

test('caps SOUL and MEMORY while building the per-turn DSH prompt', async () => {
  await withTemp(async (directory) => {
    const root = path.join(directory, 'bot-home')
    await mkdir(root, { recursive: true })
    await writeFile(path.join(root, 'SOUL.md'), '灵'.repeat(MAX_SOUL_CHARS + 25) + 'SOUL_TAIL')
    await writeFile(path.join(root, 'MEMORY.md'), '记'.repeat(MAX_MEMORY_CHARS + 25) + 'MEMORY_TAIL')

    const context = await new MemoryStore(root).loadContext()

    assert.equal(Array.from(context.soul).length, MAX_SOUL_CHARS)
    assert.equal(Array.from(context.memory).length, MAX_MEMORY_CHARS)
    assert.equal(context.soulTruncated, true)
    assert.equal(context.memoryTruncated, true)

    const prompt = buildDshPrompt('原始问题', context)
    assert.match(prompt, /SOUL\.md/)
    assert.match(prompt, /MEMORY\.md/)
    assert.match(prompt, /已截断/)
    assert.doesNotMatch(prompt, /SOUL_TAIL|MEMORY_TAIL/)
    assert.ok(prompt.endsWith('原始问题'))
  })
})

test('prints memory and explains an empty initialized MEMORY.md', async () => {
  await withTemp(async (directory) => {
    const root = path.join(directory, 'bot-home')
    const store = new MemoryStore(root)
    await store.initialize()

    assert.equal(formatMemoryReply(await store.loadContext()), '还没有保存的长期记忆。')
    await store.remember('早餐通常吃燕麦')
    assert.match(formatMemoryReply(await store.loadContext()), /早餐通常吃燕麦/)
  })
})

test('keeps the old MEMORY.md if an atomic replace fails', async () => {
  await withTemp(async (directory) => {
    const root = path.join(directory, 'bot-home')
    const store = new MemoryStore(root)
    await store.initialize()
    await store.remember('旧记忆')
    await chmod(root, 0o500)
    try {
      await assert.rejects(() => store.remember('新记忆'))
    } finally {
      await chmod(root, 0o700)
    }
    assert.match(await readFile(path.join(root, 'MEMORY.md'), 'utf8'), /- 旧记忆/)
    assert.doesNotMatch(await readFile(path.join(root, 'MEMORY.md'), 'utf8'), /新记忆/)
  })
})
