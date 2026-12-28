import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  TaskFileError,
  TaskStore,
  type WorkerTask,
} from '../src/workers/store.js'

function task(overrides: Partial<WorkerTask> = {}): WorkerTask {
  return {
    id: 'task-one',
    chatId: 'oc_one',
    projectPath: '/repo',
    worktreePath: '/worktrees/task-one',
    instruction: '修复一个小问题',
    backend: 'codex',
    status: 'starting',
    createdAt: '2026-12-27T08:00:00.000Z',
    ...overrides,
  }
}

async function withTemp(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mylulu-worker-store-'))
  try {
    await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

test('persists tasks atomically with owner-only permissions and reloads them', async () => {
  await withTemp(async (directory) => {
    const file = path.join(directory, 'bot-home', 'tasks.json')
    const store = new TaskStore(file)
    await store.initialize()
    await store.upsert(task())
    await store.upsert(
      task({
        id: 'task-two',
        backend: 'dsh',
        workerSessionId: 'session-dsh-worker',
        status: 'completed',
        result: '已完成',
        finishedAt: '2026-12-27T08:01:00.000Z',
      }),
    )

    assert.equal((await stat(file)).mode & 0o777, 0o600)
    assert.deepEqual(
      (await readdir(path.dirname(file))).filter((name) => name.endsWith('.tmp')),
      [],
    )

    const reloaded = new TaskStore(file)
    await reloaded.initialize()
    const tasks = await reloaded.list()
    assert.deepEqual(tasks.map((item) => item.id), ['task-two', 'task-one'])
    assert.equal((await reloaded.get('task-two'))?.result, '已完成')
    assert.equal((await reloaded.get('task-two'))?.backend, 'dsh')
    assert.equal(
      (await reloaded.get('task-two'))?.workerSessionId,
      'session-dsh-worker',
    )
  })
})

test('loads legacy P4 tasks without backend as codex tasks', async () => {
  await withTemp(async (directory) => {
    const file = path.join(directory, 'tasks.json')
    const legacy = task()
    const record = { ...legacy } as Record<string, unknown>
    delete record.backend
    await writeFile(file, JSON.stringify([record]), 'utf8')

    const store = new TaskStore(file)
    await store.initialize()
    const loaded = await store.get('task-one')
    assert.equal(loaded?.backend, 'codex')
    assert.equal(loaded?.workerSessionId, undefined)
  })
})

test('marks tasks that were in flight at startup as needing review without touching completed tasks', async () => {
  await withTemp(async (directory) => {
    const file = path.join(directory, 'tasks.json')
    const store = new TaskStore(file)
    await store.upsert(task({ id: 'task-starting', status: 'starting' }))
    await store.upsert(task({ id: 'task-running', status: 'running' }))
    await store.upsert(task({ id: 'task-done', status: 'completed', result: '保留结果' }))

    const restarted = new TaskStore(file)
    await restarted.initialize()
    await restarted.markRunningAsNeedsReview()

    assert.equal((await restarted.get('task-starting'))?.status, 'needs-review')
    assert.equal((await restarted.get('task-running'))?.status, 'needs-review')
    assert.match((await restarted.get('task-running'))?.error ?? '', /重启/)
    assert.equal((await restarted.get('task-done'))?.status, 'completed')
    assert.equal((await restarted.get('task-done'))?.result, '保留结果')
  })
})

test('keeps a corrupt or structurally invalid task file unchanged', async () => {
  await withTemp(async (directory) => {
    const file = path.join(directory, 'tasks.json')
    for (const original of [
      '{"broken"',
      JSON.stringify([{ id: 'task-one', status: 'unexpected' }]),
      JSON.stringify([{ ...task(), backend: 'other' }]),
      JSON.stringify([task(), task()]),
    ]) {
      await writeFile(file, original, 'utf8')
      const store = new TaskStore(file)
      await assert.rejects(() => store.initialize(), TaskFileError)
      assert.equal(await readFile(file, 'utf8'), original)
    }
  })
})

test('keeps the previous file and in-memory task when an atomic replace fails', async () => {
  await withTemp(async (directory) => {
    const file = path.join(directory, 'tasks.json')
    const store = new TaskStore(file)
    await store.upsert(task({ id: 'task-one', status: 'completed', result: '旧结果' }))
    await chmod(directory, 0o500)
    try {
      await assert.rejects(() =>
        store.upsert(task({ id: 'task-one', status: 'completed', result: '新结果' })),
      )
      assert.equal((await store.get('task-one'))?.result, '旧结果')
      assert.match(await readFile(file, 'utf8'), /旧结果/)
    } finally {
      await chmod(directory, 0o700)
    }
  })
})
