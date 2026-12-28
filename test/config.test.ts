import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  CredentialFileError,
  MissingConfigError,
  loadDshSettings,
  loadFeishuCredentials,
  parseMode,
  resolveBotHome,
} from '../src/config.js'

test('loads Feishu credentials from the environment', () => {
  const credentials = loadFeishuCredentials({
    FEISHU_APP_ID: 'cli_example',
    FEISHU_APP_SECRET: 'example-secret',
  })

  assert.deepEqual(credentials, {
    appId: 'cli_example',
    appSecret: 'example-secret',
  })
})

test('reports missing Feishu variable names without echoing values', () => {
  assert.throws(
    () => loadFeishuCredentials({ FEISHU_APP_ID: '  ', FEISHU_APP_SECRET: 'sensitive-value' }),
    (error: unknown) => {
      assert.ok(error instanceof MissingConfigError)
      assert.deepEqual(error.missing, ['FEISHU_APP_ID'])
      assert.match(error.message, /FEISHU_APP_ID/)
      assert.doesNotMatch(error.message, /sensitive-value/)
      return true
    },
  )
})

test('reports both missing Feishu variables', () => {
  assert.throws(
    () => loadFeishuCredentials({}),
    (error: unknown) => {
      assert.ok(error instanceof MissingConfigError)
      assert.deepEqual(error.missing, ['FEISHU_APP_ID', 'FEISHU_APP_SECRET'])
      return true
    },
  )
})

test('uses the dedicated DSH and Bot home defaults', () => {
  const home = '/Users/example'
  assert.equal(resolveBotHome({}, home), '/Users/example/.mylulu')
  assert.deepEqual(loadDshSettings({}, home), {
    dshHome: '/Users/example/.dsh/mylulu-bot',
    workingDirectory: '/Users/example/.mylulu',
    profile: 'mylulu-bot',
    command: 'dsh',
    timeoutMs: 120000,
    workerWorktreeRoot: '/Users/example/.mylulu/worktrees',
    workerCommand: 'codex',
    workerTimeoutMs: 1800000,
    workerDshHome: '/Users/example/.dsh/mylulu-worker',
    workerDshProfile: 'mylulu-worker',
  })
})

test('expands a configured BOT_HOME and does not reuse the host DSH_HOME', () => {
  const settings = loadDshSettings(
    { BOT_HOME: '~/custom-bot', DSH_HOME: '/some/host/home' },
    '/Users/example',
  )

  assert.equal(settings.workingDirectory, '/Users/example/custom-bot')
  assert.equal(settings.dshHome, '/Users/example/.dsh/mylulu-bot')
  assert.equal(settings.profile, 'mylulu-bot')
})

test('configures Worker paths, Codex command and timeout with safe defaults', () => {
  const defaults = loadDshSettings(
    { BOT_HOME: '~/custom-bot' },
    '/Users/example',
  )
  assert.equal(defaults.workerWorktreeRoot, '/Users/example/custom-bot/worktrees')

  const configured = loadDshSettings(
    {
      WORKER_WORKTREE_ROOT: '~/worker-trees',
      CODEX_COMMAND: '/opt/codex/bin/codex',
      WORKER_TIMEOUT_MS: '4500',
    },
    '/Users/example',
  )
  assert.equal(configured.workerWorktreeRoot, '/Users/example/worker-trees')
  assert.equal(configured.workerCommand, '/opt/codex/bin/codex')
  assert.equal(configured.workerTimeoutMs, 4500)
  assert.equal(configured.workerDshHome, '/Users/example/.dsh/mylulu-worker')
  assert.equal(configured.workerDshProfile, 'mylulu-worker')

  assert.equal(
    loadDshSettings({ WORKER_TIMEOUT_MS: 'not-a-number' }, '/Users/example')
      .workerTimeoutMs,
    1800000,
  )
  assert.equal(
    loadDshSettings({ WORKER_TIMEOUT_MS: 'Infinity' }, '/Users/example')
      .workerTimeoutMs,
    1800000,
  )
})

test('parses explicit echo and default formal modes', () => {
  assert.equal(parseMode([]), 'dsh')
  assert.equal(parseMode(['--mode', 'echo']), 'echo')
  assert.equal(parseMode(['--mode=echo']), 'echo')
  assert.equal(parseMode(['--mode', 'dsh']), 'dsh')
  assert.throws(() => parseMode(['--mode', 'other']), /启动模式/)
  assert.throws(() => parseMode(['--unexpected']), /启动模式/)
})

function withTemp(run: (directory: string) => void): void {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'mylulu-config-'))
  try {
    run(directory)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

test('loads Feishu credentials from an owner-only host credential file', () => {
  withTemp((directory) => {
    const file = path.join(directory, 'feishu-credentials.json')
    writeFileSync(file, JSON.stringify({ appId: 'cli_example', appSecret: 'file-secret' }), {
      mode: 0o600,
    })
    chmodSync(file, 0o600)

    assert.deepEqual(loadFeishuCredentials({}, file), {
      appId: 'cli_example',
      appSecret: 'file-secret',
    })
  })
})

test('environment credentials take precedence without reading an insecure file', () => {
  withTemp((directory) => {
    const file = path.join(directory, 'feishu-credentials.json')
    writeFileSync(file, 'not-json', {
      mode: 0o644,
    })
    chmodSync(file, 0o644)

    assert.deepEqual(
      loadFeishuCredentials(
        { FEISHU_APP_ID: 'cli_env', FEISHU_APP_SECRET: 'env-secret' },
        file,
      ),
      { appId: 'cli_env', appSecret: 'env-secret' },
    )
  })
})

test('refuses a credential file with group or other permissions without echoing values', () => {
  withTemp((directory) => {
    const file = path.join(directory, 'feishu-credentials.json')
    writeFileSync(file, JSON.stringify({ appId: 'cli_visible', appSecret: 'secret-visible' }), {
      mode: 0o644,
    })
    chmodSync(file, 0o644)

    assert.throws(
      () => loadFeishuCredentials({}, file),
      (error: unknown) => {
        assert.ok(error instanceof CredentialFileError)
        assert.match(error.message, /chmod 600/)
        assert.match(error.message, /feishu-credentials\.json/)
        assert.doesNotMatch(error.message, /cli_visible|secret-visible/)
        return true
      },
    )
  })
})

test('reports an invalid credential file without exposing its content', () => {
  withTemp((directory) => {
    const file = path.join(directory, 'feishu-credentials.json')
    writeFileSync(file, '{"appId":"cli_example","appSecret":"secret-value", broken', {
      mode: 0o600,
    })
    chmodSync(file, 0o600)

    assert.throws(
      () => loadFeishuCredentials({}, file),
      (error: unknown) => {
        assert.ok(error instanceof CredentialFileError)
        assert.match(error.message, /格式无效/)
        assert.doesNotMatch(error.message, /secret-value/)
        return true
      },
    )
  })
})

test('falls back to an error naming missing variables when the credential file is absent', () => {
  withTemp((directory) => {
    assert.throws(
      () => loadFeishuCredentials({}, path.join(directory, 'absent.json')),
      MissingConfigError,
    )
  })
})
