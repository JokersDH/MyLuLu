import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import type { DshSettings } from '../src/config.js'
import { prepareDshHandler } from '../src/index.js'

const entry = fileURLToPath(new URL('../src/index.js', import.meta.url))

function environmentWithoutFeishu(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (key.startsWith('FEISHU_') || key.startsWith('LARK_')) delete env[key]
  }
  env.BOT_HOME = path.join(os.tmpdir(), `mylulu-cli-test-${process.pid}-empty-bot-home`)
  return env
}

for (const args of [[], ['--mode', 'echo']]) {
  test(`missing Feishu credentials fail clearly for ${args.length ? 'echo' : 'formal'} mode`, () => {
    const result = spawnSync(process.execPath, [entry, ...args], {
      cwd: path.dirname(entry),
      env: environmentWithoutFeishu(),
      encoding: 'utf8',
      timeout: 5000,
    })

    assert.equal(result.error, undefined)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /FEISHU_APP_ID/)
    assert.match(result.stderr, /FEISHU_APP_SECRET/)
  })
}

test('an invalid Feishu App ID exits before connecting and does not echo values', () => {
  const result = spawnSync(process.execPath, [entry, '--mode', 'echo'], {
    cwd: path.dirname(entry),
    env: {
      ...environmentWithoutFeishu(),
      FEISHU_APP_ID: 'not-an-app-id-secret-value',
      FEISHU_APP_SECRET: 'app-secret-value',
    },
    encoding: 'utf8',
    timeout: 5000,
  })

  assert.equal(result.status, 1)
  assert.match(result.stderr, /FEISHU_APP_ID/)
  assert.doesNotMatch(result.stderr, /not-an-app-id-secret-value|app-secret-value/)
})

test('formal startup rejects a missing dedicated DSH profile', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mylulu-cli-'))
  try {
    const settings: DshSettings = {
      dshHome: path.join(root, 'missing-dsh-home'),
      workingDirectory: path.join(root, 'bot-home'),
      profile: 'mylulu-bot',
      command: 'dsh',
      timeoutMs: 1000,
      workerWorktreeRoot: path.join(root, 'worktrees'),
      workerCommand: 'codex',
      workerTimeoutMs: 1800000,
      workerDshHome: path.join(root, 'dsh-worker-home'),
      workerDshProfile: 'mylulu-worker',
    }
    await assert.rejects(() => prepareDshHandler(settings), /专用 DSH profile/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('formal startup preserves a corrupt session file and refuses to start', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mylulu-cli-'))
  try {
    const dshHome = path.join(root, 'dsh-home')
    const profile = path.join(dshHome, 'profiles', 'mylulu-bot')
    const botHome = path.join(root, 'bot-home')
    await mkdir(profile, { recursive: true })
    await writeFile(path.join(profile, 'package.json'), '{}', 'utf8')
    await writeFile(path.join(profile, 'cordis.patch.yml'), '[]\n', 'utf8')
    await mkdir(botHome, { recursive: true })
    const sessionsFile = path.join(botHome, 'sessions.json')
    await writeFile(sessionsFile, '{"broken"', 'utf8')

    await assert.rejects(
      () =>
        prepareDshHandler({
          dshHome,
          workingDirectory: botHome,
          profile: 'mylulu-bot',
          command: 'dsh',
          timeoutMs: 1000,
          workerWorktreeRoot: path.join(root, 'worktrees'),
          workerCommand: 'codex',
          workerTimeoutMs: 1800000,
          workerDshHome: path.join(root, 'dsh-worker-home'),
          workerDshProfile: 'mylulu-worker',
        }),
      /sessions\.json/,
    )
    assert.equal(await readFile(sessionsFile, 'utf8'), '{"broken"')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('prepareDshHandler wires schedule commands through attachTransport and shuts down cleanly', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mylulu-cli-'))
  try {
    const dshHome = path.join(root, 'dsh-home')
    const profile = path.join(dshHome, 'profiles', 'mylulu-bot')
    const botHome = path.join(root, 'bot-home')
    await mkdir(profile, { recursive: true })
    await mkdir(botHome, { recursive: true })
    await writeFile(path.join(profile, 'package.json'), '{}', 'utf8')
    await writeFile(path.join(profile, 'cordis.patch.yml'), '[]\n', 'utf8')

    const handler = await prepareDshHandler(
      {
        dshHome,
        workingDirectory: botHome,
        profile: 'mylulu-bot',
        command: 'dsh',
        timeoutMs: 1000,
        workerWorktreeRoot: path.join(root, 'worktrees'),
        workerCommand: 'codex',
        workerTimeoutMs: 1800000,
        workerDshHome: path.join(root, 'dsh-worker-home'),
        workerDshProfile: 'mylulu-worker',
      },
      { info: () => {}, warn: () => {}, error: () => {} },
    )
    const sent: Array<[string, string]> = []
    const sendText = async (chatId: string, text: string): Promise<void> => {
      sent.push([chatId, text])
    }
    try {
      assert.equal(
        await readFile(
          path.join(root, 'dsh-home', '..', 'mylulu-reviewer', 'profiles', 'mylulu-reviewer', 'package.json'),
          'utf8',
        ),
        await readFile(path.join(dshHome, 'profiles', 'mylulu-bot', 'package.json'), 'utf8'),
      )
      await handler.attachTransport?.({
        sendText,
        sendTargetText: async (target, text) => {
          sent.push([target.chatId, text])
        },
      })
      await handler(
        {
          chatId: 'oc_schedule_integration',
          messageId: 'om_schedule_integration',
          text: '/schedule daily 09:00 :: 集成定时',
        },
        sendText,
      )
      assert.match(sent.at(-1)?.[1] ?? '', /定时计划已创建/)
      const stored = JSON.parse(
        await readFile(path.join(botHome, 'schedules.json'), 'utf8'),
      ) as Array<{ instruction: string }>
      assert.equal(stored[0]?.instruction, '集成定时')

      await handler(
        {
          chatId: 'oc_schedule_integration',
          messageId: 'om_schedules_list',
          text: '/schedules',
        },
        sendText,
      )
      assert.match(sent.at(-1)?.[1] ?? '', /集成定时/)
    } finally {
      await handler.shutdown?.()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
