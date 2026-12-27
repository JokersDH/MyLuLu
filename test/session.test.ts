import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { SessionFileError, createSessionStore } from '../src/runtime/session.js'

async function withTemp(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mylulu-session-'))
  try {
    await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

test('treats a missing file as empty and persists mappings across reloads', async () => {
  await withTemp(async (directory) => {
    const file = path.join(directory, 'bot-home', 'sessions.json')
    const first = createSessionStore(file)

    assert.equal(await first.get('oc_one'), undefined)
    await first.set('oc_one', 'session-one')
    await first.set('oc_two', 'session-two')
    assert.equal(await first.get('oc_one'), 'session-one')

    const reloaded = createSessionStore(file)
    assert.equal(await reloaded.get('oc_one'), 'session-one')
    assert.equal(await reloaded.get('oc_two'), 'session-two')
  })
})

test('clears one chat without disturbing another', async () => {
  await withTemp(async (directory) => {
    const file = path.join(directory, 'sessions.json')
    const store = createSessionStore(file)
    await store.set('oc_one', 'session-one')
    await store.set('oc_two', 'session-two')

    await store.clear('oc_one')

    assert.equal(await store.get('oc_one'), undefined)
    assert.equal(await store.get('oc_two'), 'session-two')
    const reloaded = createSessionStore(file)
    assert.equal(await reloaded.get('oc_one'), undefined)
    assert.equal(await reloaded.get('oc_two'), 'session-two')
  })
})

test('serializes concurrent writes without losing either chat', async () => {
  await withTemp(async (directory) => {
    const file = path.join(directory, 'sessions.json')
    const store = createSessionStore(file)
    const writes: Promise<void>[] = []
    for (let index = 0; index < 20; index += 1) {
      writes.push(store.set(`oc_${index}`, `session-${index}`))
    }

    await Promise.all(writes)

    const reloaded = createSessionStore(file)
    for (let index = 0; index < 20; index += 1) {
      assert.equal(await reloaded.get(`oc_${index}`), `session-${index}`)
    }
    assert.deepEqual(
      (await readdir(directory)).filter((name) => name.includes('.tmp')),
      [],
    )
  })
})

test('preserves a corrupt file and reports a recovery action on read or write', async () => {
  await withTemp(async (directory) => {
    const file = path.join(directory, 'sessions.json')
    const original = '{"oc_one": "session-one", broken'
    await writeFile(file, original, 'utf8')
    const store = createSessionStore(file)

    for (const operation of [
      () => store.get('oc_one'),
      () => store.set('oc_two', 'session-two'),
      () => store.clear('oc_one'),
    ]) {
      await assert.rejects(operation, (error: unknown) => {
        assert.ok(error instanceof SessionFileError)
        assert.match(error.message, /sessions\.json/)
        assert.match(error.message, /备份/)
        assert.match(error.message, /移走/)
        return true
      })
    }

    assert.equal(await readFile(file, 'utf8'), original)
  })
})

test('rejects a structurally invalid session mapping without overwriting it', async () => {
  await withTemp(async (directory) => {
    const file = path.join(directory, 'sessions.json')
    const original = JSON.stringify({ oc_one: 42 })
    await writeFile(file, original, 'utf8')

    await assert.rejects(() => createSessionStore(file).get('oc_one'), SessionFileError)
    assert.equal(await readFile(file, 'utf8'), original)
  })
})

test('keeps the previous in-memory mapping and file when an atomic replace fails', async () => {
  await withTemp(async (directory) => {
    const file = path.join(directory, 'sessions.json')
    const store = createSessionStore(file)
    await store.set('oc_one', 'session-old')
    await chmod(directory, 0o500)
    try {
      await assert.rejects(() => store.set('oc_one', 'session-new'))
      assert.equal(await store.get('oc_one'), 'session-old')
      assert.equal(await readFile(file, 'utf8'), '{\n  "oc_one": "session-old"\n}\n')
    } finally {
      await chmod(directory, 0o700)
    }
  })
})
