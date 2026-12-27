import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { DshError, createDshAsk } from '../src/agents/dsh/index.js'

const fixture = fileURLToPath(new URL('./fixtures/fake-dsh.js', import.meta.url))

interface Report {
  pid: number
  argv: string[]
  input: string
  leakedEnvKeys: string[]
  dshHome: string | undefined
  dshProfile: string | undefined
  inheritedHarnessSession: string | null
  inheritedProfileDir: string | null
}

async function withTemp(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mylulu-dsh-'))
  try {
    await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

function makeAsk(
  directory: string,
  scenario: string,
  overrides: { timeoutMs?: number; killGraceMs?: number } = {},
) {
  const reportPath = path.join(directory, 'report.json')
  const ask = createDshAsk({
    command: process.execPath,
    commandArgs: [fixture],
    dshHome: path.join(directory, 'dsh-home'),
    workingDirectory: directory,
    env: {
      ...process.env,
      FAKE_DSH_SCENARIO: scenario,
      FAKE_DSH_REPORT: reportPath,
      FEISHU_APP_ID: 'must-not-leak',
      FEISHU_APP_SECRET: 'must-not-leak',
      LARK_APP_SECRET: 'must-not-leak',
      DSH_SESSION_ID: 'harness-session',
      DSH_PROFILE_DIR: '/harness/profile-directory',
    },
    ...overrides,
  })
  return { ask, reportPath }
}

async function readReport(file: string): Promise<Report> {
  return JSON.parse(await readFile(file, 'utf8')) as Report
}

test('runs DSH with stdin, split NDJSON, no final newline and sanitized env', { timeout: 5000 }, async () => {
  await withTemp(async (directory) => {
    const { ask, reportPath } = makeAsk(directory, 'success-split', { timeoutMs: 3000 })
    const prompt = '第一行\n$HOME "双引号" \'单引号\' ; echo not-a-command'

    const result = await ask(prompt)

    assert.deepEqual(result, { text: prompt, sessionId: 'session-fake-1' })
    const report = await readReport(reportPath)
    assert.equal(report.input, prompt)
    assert.deepEqual(report.argv, ['--profile', 'mylulu-bot', '--json', '-'])
    assert.deepEqual(report.leakedEnvKeys, [])
    assert.equal(report.dshHome, path.join(directory, 'dsh-home'))
    assert.equal(report.dshProfile, 'mylulu-bot')
    assert.equal(report.inheritedHarnessSession, null)
    assert.equal(report.inheritedProfileDir, null)
  })
})

test('passes an existing session ID and verifies the returned session', { timeout: 5000 }, async () => {
  await withTemp(async (directory) => {
    const { ask, reportPath } = makeAsk(directory, 'success-split', { timeoutMs: 3000 })

    const result = await ask('继续', 'session-existing')

    assert.equal(result.sessionId, 'session-existing')
    const report = await readReport(reportPath)
    assert.deepEqual(report.argv, [
      '--profile',
      'mylulu-bot',
      '--json',
      '--session-id',
      'session-existing',
      '-',
    ])
  })
})

const failures: Array<[string, string, string | undefined]> = [
  ['missing-final', 'missing-final', undefined],
  ['missing-session', 'missing-session', undefined],
  ['empty-final', 'empty-final', undefined],
  ['error-event', 'error-event', undefined],
  ['exit-nonzero', 'exit', undefined],
  ['invalid-json', 'protocol', undefined],
  ['session-mismatch', 'session-mismatch', 'session-old'],
]

for (const [scenario, kind, existing] of failures) {
  test(`rejects ${scenario} as ${kind}`, { timeout: 5000 }, async () => {
    await withTemp(async (directory) => {
      const { ask } = makeAsk(directory, scenario, { timeoutMs: 3000 })
      await assert.rejects(
        () => ask('测试输入', existing),
        (error: unknown) => {
          assert.ok(error instanceof DshError)
          assert.equal(error.kind, kind)
          assert.doesNotMatch(error.message, /sensitive-error-detail|测试输入/)
          return true
        },
      )
    })
  })
}

test('kills and reaps a timed-out process without leaking the input', { timeout: 5000 }, async () => {
  await withTemp(async (directory) => {
    const { ask, reportPath } = makeAsk(directory, 'timeout', {
      timeoutMs: 200,
      killGraceMs: 100,
    })

    await assert.rejects(
      () => ask('private-timeout-input'),
      (error: unknown) => {
        assert.ok(error instanceof DshError)
        assert.equal(error.kind, 'timeout')
        assert.doesNotMatch(error.message, /private-timeout-input/)
        return true
      },
    )

    const report = await readReport(reportPath)
    assert.throws(() => process.kill(report.pid, 0), { code: 'ESRCH' })
  })
})
