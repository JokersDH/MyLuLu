import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { resolveBotHome } from '../config.js'

const execFileAsync = promisify(execFile)

export const SERVICE_LABEL = 'com.jokersdh.mylulu'
export const LAUNCHD_THROTTLE_SECONDS = 60
const SERVICE_UMASK = 0o077

export interface ServiceOptions {
  projectRoot: string
  homeDirectory: string
  botHome: string
  nodePath: string
  entryPath: string
  plistPath: string
  logsDirectory: string
  templatePath: string
  launchctlPath: string
  pathEnv: string
  uid: number
  throttleSeconds: number
  unloadWaitMs?: number
  bootstrapAttempts?: number
  bootstrapRetryDelayMs?: number
}

export interface ServiceStatus {
  installed: boolean
  loaded: boolean
  state: string | undefined
  pid: number | undefined
  lastExitCode: number | undefined
}

function projectRootFromModule(): string {
  const here = path.dirname(fileURLToPath(import.meta.url))
  return path.resolve(here, '..', '..', '..')
}

export function defaultServiceOptions(
  env: NodeJS.ProcessEnv = process.env,
  homeDirectory: string = os.homedir(),
): ServiceOptions {
  const projectRoot = projectRootFromModule()
  const botHome = resolveBotHome(env, homeDirectory)
  const nodePath = process.execPath
  return {
    projectRoot,
    homeDirectory,
    botHome,
    nodePath,
    entryPath: path.join(projectRoot, 'dist', 'src', 'index.js'),
    plistPath: path.join(
      homeDirectory,
      'Library',
      'LaunchAgents',
      `${SERVICE_LABEL}.plist`,
    ),
    logsDirectory: path.join(botHome, 'logs'),
    templatePath: path.join(
      projectRoot,
      'resources',
      'com.jokersdh.mylulu.plist.template',
    ),
    launchctlPath: '/bin/launchctl',
    pathEnv: [
      path.dirname(nodePath),
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
      '/usr/sbin',
      '/sbin',
    ].join(':'),
    uid: typeof process.getuid === 'function' ? process.getuid() : 0,
    throttleSeconds: LAUNCHD_THROTTLE_SECONDS,
  }
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

export function renderServicePlist(template: string, options: ServiceOptions): string {
  const values: Record<string, string> = {
    LABEL: SERVICE_LABEL,
    NODE_PATH: options.nodePath,
    ENTRY_PATH: options.entryPath,
    PROJECT_ROOT: options.projectRoot,
    BOT_HOME: options.botHome,
    HOME_DIRECTORY: options.homeDirectory,
    PATH_ENV: options.pathEnv,
    STDOUT_PATH: path.join(options.logsDirectory, 'service.stdout.log'),
    STDERR_PATH: path.join(options.logsDirectory, 'service.stderr.log'),
    THROTTLE_SECONDS: String(options.throttleSeconds),
    UMASK: String(SERVICE_UMASK),
  }
  let rendered = template
  for (const [key, value] of Object.entries(values)) {
    rendered = rendered.replaceAll(`{{${key}}}`, escapeXml(value))
  }
  return rendered
}

interface LaunchctlResult {
  ok: boolean
  stdout: string
  stderr: string
}

async function runLaunchctl(
  options: ServiceOptions,
  args: string[],
): Promise<LaunchctlResult> {
  try {
    const { stdout, stderr } = await execFileAsync(options.launchctlPath, args, {
      timeout: 15_000,
      maxBuffer: 1024 * 1024,
    })
    return { ok: true, stdout: String(stdout), stderr: String(stderr) }
  } catch (error) {
    const failure = error as { stdout?: unknown; stderr?: unknown }
    return {
      ok: false,
      stdout: typeof failure.stdout === 'string' ? failure.stdout : '',
      stderr: typeof failure.stderr === 'string' ? failure.stderr : '',
    }
  }
}

function safeLaunchctlFailure(result: LaunchctlResult): string {
  const text = (result.stderr || result.stdout).trim()
  return text ? text.slice(0, 300) : 'launchctl 返回非零状态'
}

async function writePlistAtomically(plistPath: string, content: string): Promise<void> {
  const directory = path.dirname(plistPath)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const temporary = path.join(
    directory,
    `.${path.basename(plistPath)}.${process.pid}.${Date.now()}.tmp`,
  )
  try {
    await writeFile(temporary, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    await rename(temporary, plistPath)
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
}

async function isServiceLoaded(options: ServiceOptions): Promise<boolean> {
  const printed = await runLaunchctl(options, [
    'print',
    `gui/${options.uid}/${SERVICE_LABEL}`,
  ])
  return printed.ok
}

export async function installService(options: ServiceOptions): Promise<void> {
  try {
    await access(options.entryPath, constants.R_OK)
  } catch {
    throw new Error(`找不到构建产物：${options.entryPath}。请先运行 npm run build。`)
  }
  let template: string
  try {
    template = await readFile(options.templatePath, 'utf8')
  } catch {
    throw new Error(`找不到 launchd 模板：${options.templatePath}。`)
  }
  await mkdir(options.logsDirectory, { recursive: true, mode: 0o700 })
  await chmod(options.logsDirectory, 0o700)
  const content = renderServicePlist(template, options)
  await runLaunchctl(options, ['bootout', `gui/${options.uid}/${SERVICE_LABEL}`])
  const unloadDeadline = Date.now() + (options.unloadWaitMs ?? 10_000)
  while (await isServiceLoaded(options)) {
    if (Date.now() >= unloadDeadline) {
      throw new Error('旧服务仍在停止中，未写入新的 launchd 配置；请稍后重试 npm run service:install。')
    }
    await delay(100)
  }
  await writePlistAtomically(options.plistPath, content)
  const attempts = options.bootstrapAttempts ?? 8
  let bootstrap: LaunchctlResult | undefined
  let loaded = false
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    bootstrap = await runLaunchctl(options, [
      'bootstrap',
      `gui/${options.uid}`,
      options.plistPath,
    ])
    if (bootstrap.ok || (await isServiceLoaded(options))) {
      loaded = true
      break
    }
    if (attempt < attempts) {
      await delay(options.bootstrapRetryDelayMs ?? 250)
    }
  }
  if (!loaded) {
    throw new Error(
      `无法加载 launchd 服务：${safeLaunchctlFailure(bootstrap ?? { ok: false, stdout: '', stderr: '' })}`,
    )
  }
  await runLaunchctl(options, ['enable', `gui/${options.uid}/${SERVICE_LABEL}`])
}

export async function uninstallService(options: ServiceOptions): Promise<void> {
  await runLaunchctl(options, ['bootout', `gui/${options.uid}/${SERVICE_LABEL}`])
  await rm(options.plistPath, { force: true })
}

export async function getServiceStatus(options: ServiceOptions): Promise<ServiceStatus> {
  let installed = false
  try {
    await access(options.plistPath, constants.F_OK)
    installed = true
  } catch {
    installed = false
  }
  const printed = await runLaunchctl(options, [
    'print',
    `gui/${options.uid}/${SERVICE_LABEL}`,
  ])
  const loaded = printed.ok
  const output = loaded ? printed.stdout : ''
  const state = /state\s*=\s*(\w+)/.exec(output)?.[1]
  const pidText = /pid\s*=\s*(\d+)/.exec(output)?.[1]
  const lastExitText = /last exit code\s*=\s*(-?\d+)/.exec(output)?.[1]
  return {
    installed,
    loaded,
    state,
    pid: pidText === undefined ? undefined : Number(pidText),
    lastExitCode: lastExitText === undefined ? undefined : Number(lastExitText),
  }
}

export async function runServiceCli(
  action: string,
  options: ServiceOptions = defaultServiceOptions(),
): Promise<number> {
  if (process.platform !== 'darwin') {
    console.error('launchd 服务仅支持 macOS。')
    return 1
  }
  if (action === 'install') {
    await installService(options)
    console.log(`MyLuLu launchd 服务已安装并加载：${SERVICE_LABEL}`)
    console.log(`plist：${options.plistPath}`)
    console.log(`日志目录：${options.logsDirectory}`)
    return 0
  }
  if (action === 'uninstall') {
    await uninstallService(options)
    console.log(`MyLuLu launchd 服务已卸载：${SERVICE_LABEL}`)
    return 0
  }
  if (action === 'status') {
    const status = await getServiceStatus(options)
    if (!status.installed && !status.loaded) {
      console.log(`MyLuLu launchd 服务未安装：${SERVICE_LABEL}`)
      return 0
    }
    console.log(
      `MyLuLu launchd 服务：${status.loaded ? '已加载' : '已安装但未加载'}（${SERVICE_LABEL}）`,
    )
    console.log(`plist：${options.plistPath}`)
    if (status.state) console.log(`状态：${status.state}`)
    if (status.pid !== undefined) console.log(`PID：${status.pid}`)
    if (status.lastExitCode !== undefined) {
      console.log(`最近退出码：${status.lastExitCode}`)
    }
    return 0
  }
  console.error('用法：node dist/src/service/launchd.js <install|uninstall|status>')
  return 1
}

const isEntry =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isEntry) {
  void runServiceCli(process.argv[2] ?? '')
    .then((code) => {
      process.exitCode = code
    })
    .catch((error: unknown) => {
      console.error(
        `服务操作失败：${error instanceof Error ? error.message : '未知错误'}`,
      )
      process.exitCode = 1
    })
}
