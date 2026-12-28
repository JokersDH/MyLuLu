import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { ScheduleFileError, ScheduleStore } from '../src/schedules/store.js'
import type { ScheduleRecord } from '../src/schedules/types.js'

function record(overrides: Partial<ScheduleRecord> = {}): ScheduleRecord {
  return {
    id: 'schedule-one',
    chatId: 'oc_one',
    kind: 'once',
    backend: 'dsh',
    instruction: '生成摘要',
    timezone: 'Asia/Shanghai',
    runAt: '2026-12-30T01:00:00.000Z',
    nextRunAt: '2026-12-30T01:00:00.000Z',
    status: 'active',
    catchUp: false,
    createdAt: '2026-12-29T00:00:00.000Z',
    updatedAt: '2026-12-29T00:00:00.000Z',
    ...overrides,
  }
}

async function withTemp(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mylulu-schedule-store-'))
  try {
    await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

test('persists schedules atomically with owner-only permissions and reloads them', async () => {
  await withTemp(async (directory) => {
    const file = path.join(directory, 'bot-home', 'schedules.json')
    const store = new ScheduleStore(file)
    await store.initialize()
    await store.upsert(record())
    const daily = record({
      id: 'schedule-daily',
      kind: 'daily',
      backend: 'codex',
      projectPath: '/repo',
      dailyTime: '09:00',
      nextRunAt: '2026-12-30T01:00:00.000Z',
      chatType: 'group',
      threadId: 'omt_thread_daily',
      sourceMessageId: 'om_schedule_command',
    })
    delete daily.runAt
    await store.upsert(daily)
    assert.equal((await stat(file)).mode & 0o777, 0o600)
    assert.deepEqual(
      (await readdir(path.dirname(file))).filter((name) => name.endsWith('.tmp')),
      [],
    )

    const reloaded = new ScheduleStore(file)
    await reloaded.initialize()
    const list = await reloaded.list()
    assert.equal(list.length, 2)
    assert.equal((await reloaded.get('schedule-daily'))?.backend, 'codex')
    assert.equal((await reloaded.get('schedule-daily'))?.projectPath, '/repo')
    assert.equal((await reloaded.get('schedule-daily'))?.chatType, 'group')
    assert.equal((await reloaded.get('schedule-daily'))?.threadId, 'omt_thread_daily')
    assert.equal(
      (await reloaded.get('schedule-daily'))?.sourceMessageId,
      'om_schedule_command',
    )
    assert.equal(await reloaded.remove('schedule-one'), true)
    await reloaded.remove('schedule-one')
    assert.equal((await reloaded.list()).length, 1)
  })
})

test('keeps a corrupt or structurally invalid schedule file unchanged', async () => {
  await withTemp(async (directory) => {
    const file = path.join(directory, 'schedules.json')
    for (const original of [
      '{"broken"',
      JSON.stringify([{ id: 'schedule-one', status: 'active' }]),
      JSON.stringify([record(), record()]),
    ]) {
      await writeFile(file, original, 'utf8')
      const store = new ScheduleStore(file)
      await assert.rejects(() => store.initialize(), ScheduleFileError)
      assert.equal(await readFile(file, 'utf8'), original)
    }
  })
})

test('keeps the old schedule file when an atomic replace fails', async () => {
  await withTemp(async (directory) => {
    const file = path.join(directory, 'schedules.json')
    const store = new ScheduleStore(file)
    await store.upsert(record({ lastResult: '旧结果', lastStatus: 'completed' }))
    await chmod(directory, 0o500)
    try {
      await assert.rejects(() =>
        store.upsert(record({ lastResult: '新结果', lastStatus: 'completed' })),
      )
      assert.equal((await store.get('schedule-one'))?.lastResult, '旧结果')
      assert.match(await readFile(file, 'utf8'), /旧结果/)
    } finally {
      await chmod(directory, 0o700)
    }
  })
})
