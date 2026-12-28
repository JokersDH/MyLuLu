import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  SERVICE_LABEL,
  getServiceStatus,
  installService,
  renderServicePlist,
  type ServiceOptions,
  uninstallService,
} from '../src/service/launchd.js'

const templatePath = fileURLToPath(
  new URL('../../resources/com.jokersdh.mylulu.plist.template', import.meta.url),
)

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

async function withTemp(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mylulu-launchd-'))
  try {
    await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function makeServiceOptions(directory: string): Promise<{
  options: ServiceOptions
  launchctlLog: string
  launchctlState: string
}> {
  const launchctlLog = path.join(directory, 'launchctl.log')
  const launchctlState = path.join(directory, 'launchctl.loaded')
  const launchctlPath = path.join(directory, 'fake-launchctl')
  await writeFile(
    launchctlPath,
    [
      '#!/bin/sh',
      `printf '%s\\n' "$*" >> ${shellQuote(launchctlLog)}`,
      `if [ "$1" = "bootout" ]; then rm -f ${shellQuote(launchctlState)}; fi`,
      `if [ "$1" = "bootstrap" ]; then : > ${shellQuote(launchctlState)}; fi`,
      'if [ "$1" = "print" ]; then',
      `  if [ ! -f ${shellQuote(launchctlState)} ]; then exit 1; fi`,
      "  printf 'state = running\\npid = 4242\\nlast exit code = 0\\n'",
      '  exit 0',
      'fi',
      'exit 0',
      '',
    ].join('\n'),
    'utf8',
  )
  await chmod(launchctlPath, 0o755)
  const entryPath = path.join(directory, 'dist', 'src', 'index.js')
  await mkdir(path.dirname(entryPath), { recursive: true })
  await writeFile(entryPath, '// fake built entry\n', 'utf8')
  const botHome = path.join(directory, 'bot-home')
  return {
    launchctlLog,
    launchctlState,
    options: {
      projectRoot: directory,
      homeDirectory: directory,
      botHome,
      nodePath: process.execPath,
      entryPath,
      plistPath: path.join(
        directory,
        'Library',
        'LaunchAgents',
        `${SERVICE_LABEL}.plist`,
      ),
      logsDirectory: path.join(botHome, 'logs'),
      templatePath,
      launchctlPath,
      pathEnv: '/custom/node/bin:/usr/bin:/bin',
      uid: 501,
      throttleSeconds: 60,
    },
  }
}

test('renders a launchd plist with formal-mode env, logs, keep-alive backoff and no credentials', async () => {
  await withTemp(async (directory) => {
    const { options } = await makeServiceOptions(directory)
    const template = await readFile(templatePath, 'utf8')
    const plist = renderServicePlist(template, options)

    assert.match(plist, new RegExp(`<string>${SERVICE_LABEL}</string>`))
    assert.match(plist, /<key>ProgramArguments<\/key>\s*<array>\s*<string>/)
    assert.match(plist, /<key>WorkingDirectory<\/key>/)
    assert.match(
      plist,
      /<key>ORCA_BACKGROUND_LAUNCH<\/key>\s*<string>1<\/string>/,
    )
    assert.ok(plist.includes(options.logsDirectory))
    assert.ok(plist.includes(path.join(options.logsDirectory, 'service.stdout.log')))
    assert.ok(plist.includes(path.join(options.logsDirectory, 'service.stderr.log')))
    assert.match(
      plist,
      /<key>KeepAlive<\/key>\s*<true\/>\s*<key>ThrottleInterval<\/key>\s*<integer>60<\/integer>/,
    )
    assert.match(plist, /<key>Umask<\/key>\s*<integer>63<\/integer>/)
    assert.doesNotMatch(plist, /appSecret|FEISHU_APP_SECRET|credentials\.json|Bearer /)

    const escaped = renderServicePlist(template, {
      ...options,
      projectRoot: '/tmp/A&B/<project>',
    })
    assert.match(escaped, /<string>\/tmp\/A&amp;B\/&lt;project&gt;<\/string>/)
  })
})

test('installService writes an owner-only plist, prepares logs, and bootstraps launchctl', async () => {
  await withTemp(async (directory) => {
    const { options, launchctlLog } = await makeServiceOptions(directory)

    await installService(options)

    const plist = await readFile(options.plistPath, 'utf8')
    assert.match(plist, new RegExp(SERVICE_LABEL))
    assert.match(plist, new RegExp(options.nodePath.replaceAll('&', '&amp;')))
    assert.match(plist, new RegExp(options.entryPath.replaceAll('&', '&amp;')))
    assert.match(plist, /<key>BOT_HOME<\/key>/)
    assert.match(plist, /<key>ORCA_BACKGROUND_LAUNCH<\/key>\s*<string>1<\/string>/)
    assert.equal((await stat(options.plistPath)).mode & 0o777, 0o600)
    assert.equal((await stat(options.logsDirectory)).mode & 0o777, 0o700)
    assert.equal((await stat(options.logsDirectory)).isDirectory(), true)

    const launchctlLines = (await readFile(launchctlLog, 'utf8')).trim().split('\n')
    assert.ok(
      launchctlLines.includes(`bootout gui/501/${SERVICE_LABEL}`),
      'install must unload an existing service first',
    )
    assert.ok(
      launchctlLines.includes(`bootstrap gui/501 ${options.plistPath}`),
      'install must bootstrap the generated plist',
    )
    assert.ok(launchctlLines.includes(`enable gui/501/${SERVICE_LABEL}`))

    const status = await getServiceStatus(options)
    assert.deepEqual(status, {
      installed: true,
      loaded: true,
      state: 'running',
      pid: 4242,
      lastExitCode: 0,
    })

    await uninstallService(options)
    await assert.rejects(() => readFile(options.plistPath, 'utf8'), /ENOENT/)
    const afterUninstall = (await readFile(launchctlLog, 'utf8')).trim().split('\n')
    assert.ok(
      afterUninstall.filter((line) => line === `bootout gui/501/${SERVICE_LABEL}`).length >= 2,
    )
  })
})

test('installService refuses to write a service before the project is built', async () => {
  await withTemp(async (directory) => {
    const { options } = await makeServiceOptions(directory)
    await rm(options.entryPath)
    await assert.rejects(() => installService(options), /npm run build/)
    await assert.rejects(() => readFile(options.plistPath, 'utf8'), /ENOENT/)
  })
})

test('installService waits for the old job to unload and retries a transient bootstrap failure', async () => {
  await withTemp(async (directory) => {
    const { options, launchctlLog, launchctlState } = await makeServiceOptions(directory)
    const bootoutSeen = path.join(directory, 'bootout.seen')
    const bootstrapAttempts = path.join(directory, 'bootstrap.attempts')
    await writeFile(launchctlState, 'loaded\n', 'utf8')
    await writeFile(
      options.launchctlPath,
      [
        '#!/bin/sh',
        `printf '%s\\n' "$*" >> ${shellQuote(launchctlLog)}`,
        'if [ "$1" = "bootout" ]; then',
        `  : > ${shellQuote(bootoutSeen)}`,
        '  exit 0',
        'fi',
        'if [ "$1" = "print" ]; then',
        `  if [ -f ${shellQuote(bootoutSeen)} ] && [ -f ${shellQuote(launchctlState)} ]; then`,
        `    rm -f ${shellQuote(launchctlState)}`,
        "    printf 'state = running\\npid = 4242\\n'",
        '    exit 0',
        '  fi',
        `  if [ ! -f ${shellQuote(bootoutSeen)} ] && [ -f ${shellQuote(launchctlState)} ]; then`,
        "    printf 'state = running\\npid = 4242\\n'",
        '    exit 0',
        '  fi',
        '  exit 1',
        'fi',
        'if [ "$1" = "bootstrap" ]; then',
        `  attempt=0; [ -f ${shellQuote(bootstrapAttempts)} ] && attempt=$(cat ${shellQuote(bootstrapAttempts)})`,
        '  attempt=$((attempt + 1))',
        `  printf '%s' "$attempt" > ${shellQuote(bootstrapAttempts)}`,
        '  if [ "$attempt" -eq 1 ]; then exit 5; fi',
        `  : > ${shellQuote(launchctlState)}`,
        '  exit 0',
        'fi',
        'exit 0',
        '',
      ].join('\n'),
      'utf8',
    )
    await chmod(options.launchctlPath, 0o755)
    options.unloadWaitMs = 500
    options.bootstrapAttempts = 3
    options.bootstrapRetryDelayMs = 1

    await installService(options)

    const lines = (await readFile(launchctlLog, 'utf8')).trim().split('\n')
    assert.equal(
      lines.filter((line) => line === `bootstrap gui/501 ${options.plistPath}`).length,
      2,
    )
    assert.ok(lines.includes(`enable gui/501/${SERVICE_LABEL}`))
    assert.equal((await getServiceStatus(options)).loaded, true)
    assert.equal(await readFile(bootstrapAttempts, 'utf8'), '2')
  })
})

test('getServiceStatus reports an absent plist and launchctl query failure without throwing', async () => {
  await withTemp(async (directory) => {
    const { options } = await makeServiceOptions(directory)
    options.launchctlPath = path.join(directory, 'missing-launchctl')
    const status = await getServiceStatus(options)
    assert.deepEqual(status, {
      installed: false,
      loaded: false,
      state: undefined,
      pid: undefined,
      lastExitCode: undefined,
    })
  })
})
