import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { InstanceLock, InstanceLockError } from '../src/runtime/lock.js'

const entry = fileURLToPath(new URL('../src/index.js', import.meta.url))

async function withTemp(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mylulu-lock-'))
  try {
    await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

test('acquires one owner-only lock, rejects a second instance, and releases it', async () => {
  await withTemp(async (directory) => {
    const file = path.join(directory, 'mylulu.lock')
    const first = new InstanceLock(file)
    const second = new InstanceLock(file)

    await first.acquire()
    assert.equal((await stat(file)).mode & 0o777, 0o600)
    assert.equal(JSON.parse(await readFile(file, 'utf8')).pid, process.pid)
    await assert.rejects(
      () => second.acquire(),
      (error: unknown) => {
        assert.ok(error instanceof InstanceLockError)
        assert.equal(error.pid, process.pid)
        assert.match(error.message, new RegExp(String(process.pid)))
        assert.match(error.message, /未启动第二个监听进程/)
        return true
      },
    )

    await first.release()
    await assert.rejects(() => readFile(file, 'utf8'), /ENOENT/)
    await second.acquire()
    await second.release()
  })
})

test('recovers a stale or malformed lock file from an earlier crashed process', async () => {
  await withTemp(async (directory) => {
    const file = path.join(directory, 'mylulu.lock')
    await writeFile(file, JSON.stringify({ pid: 2_147_483_647 }), 'utf8')
    const stale = new InstanceLock(file)
    await stale.acquire()
    assert.equal(JSON.parse(await readFile(file, 'utf8')).pid, process.pid)
    await stale.release()

    await writeFile(file, 'not-json', 'utf8')
    const malformed = new InstanceLock(file)
    await malformed.acquire()
    assert.equal(JSON.parse(await readFile(file, 'utf8')).pid, process.pid)
    await malformed.release()
  })
})

test('the CLI refuses to open a second listener when the Bot home lock is held', async () => {
  await withTemp(async (directory) => {
    await writeFile(
      path.join(directory, 'mylulu.lock'),
      JSON.stringify({ pid: process.pid }),
      'utf8',
    )
    const result = spawnSync(process.execPath, [entry], {
      cwd: path.dirname(entry),
      env: {
        ...process.env,
        BOT_HOME: directory,
        FEISHU_APP_ID: 'cli_0123456789abcdef',
        FEISHU_APP_SECRET: 'test-lock-secret-must-not-appear',
        ORCA_BACKGROUND_LAUNCH: '1',
      },
      encoding: 'utf8',
      timeout: 5000,
    })
    assert.equal(result.error, undefined)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /已有 MyLuLu 实例在运行/)
    assert.match(result.stderr, new RegExp(String(process.pid)))
    assert.doesNotMatch(result.stderr, /test-lock-secret-must-not-appear/)
  })
})
