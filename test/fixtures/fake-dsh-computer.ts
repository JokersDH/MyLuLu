import { spawn } from 'node:child_process'
import fs from 'node:fs'

const scenario = process.env.FAKE_DSH_COMPUTER_SCENARIO ?? 'ready'
const reportPath = process.env.FAKE_DSH_COMPUTER_REPORT
const statePath = process.env.FAKE_DSH_COMPUTER_STATE
const pidFile = process.env.FAKE_DSH_COMPUTER_PID_FILE
const chunks: Buffer[] = []
for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk))
const input = Buffer.concat(chunks).toString('utf8')
const argv = process.argv.slice(2)

function option(name: string): string | undefined {
  const index = argv.indexOf(name)
  return index >= 0 ? argv[index + 1] : undefined
}

const sessionIdArg = option('--session-id')
const generatedSession = process.env.FAKE_DSH_COMPUTER_SESSION_ID ?? 'session-fake-computer-1'
const sessionId = sessionIdArg ?? generatedSession

if (statePath) {
  let state: { invocations?: number } = {}
  try {
    state = JSON.parse(fs.readFileSync(statePath, 'utf8')) as { invocations?: number }
  } catch {
    state = {}
  }
  state.invocations = (state.invocations ?? 0) + 1
  fs.writeFileSync(statePath, JSON.stringify(state), 'utf8')
}

if (reportPath) {
  fs.appendFileSync(
    reportPath,
    `${JSON.stringify({
      pid: process.pid,
      cwd: process.cwd(),
      argv,
      input,
      profileArg: option('--profile') ?? null,
      sessionIdArg: sessionIdArg ?? null,
      jsonFlag: argv.includes('--json'),
      stdinMarker: argv.at(-1) === '-',
      dshHome: process.env.DSH_HOME,
      dshProfile: process.env.DSH_PROFILE,
      leakedEnvKeys: Object.keys(process.env).filter(
        (key) =>
          key.startsWith('FEISHU_') ||
          key.startsWith('LARK_') ||
          key === 'DSH_SESSION_ID' ||
          key === 'DSH_PROFILE_DIR' ||
          key === 'DSH_WEB_URL',
      ),
    })}\n`,
    'utf8',
  )
}

const line = (value: unknown): string => `${JSON.stringify(value)}\n`
const write = (value: string): Promise<void> =>
  new Promise((resolve, reject) => {
    process.stdout.write(value, (error) => (error ? reject(error) : resolve()))
  })
const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

const emit = async (events: unknown[]): Promise<void> => {
  for (const event of events) await write(line(event))
}

if (scenario === 'slow') {
  if (process.env.FAKE_DSH_COMPUTER_IGNORE_SIGTERM === '1') {
    process.on('SIGTERM', () => {})
  }
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
  })
  if (pidFile) {
    fs.writeFileSync(
      pidFile,
      JSON.stringify({ parent: process.pid, child: child.pid }),
      'utf8',
    )
  }
  await write(line({ type: 'session', sessionId, cwd: process.cwd() }))
  await delay(10)
  setInterval(() => {}, 1000)
} else if (scenario === 'ask') {
  if (sessionIdArg) {
    await emit([
      { type: 'session', sessionId, cwd: process.cwd() },
      { type: 'text', text: `已收到补充答案：${input}` },
      {
        type: 'final',
        sessionId,
        reason: { kind: 'completed' },
        text: `ANSWERED_OK:${input}`,
      },
    ])
  } else {
    await emit([
      { type: 'session', sessionId, cwd: process.cwd() },
      {
        type: 'tool_call',
        callId: 'call-ask-1',
        tool: 'ask_user_question',
        input: {
          questions: [
            {
              id: 'confirm',
              question: '要继续吗？',
              options: [{ label: '继续' }, { label: '先停下' }],
            },
          ],
        },
      },
      {
        type: 'tool_result',
        callId: 'call-ask-1',
        status: 'error',
        result: 'no answerer is available in headless mode',
        error: { name: 'ToolContextUnavailableError', code: 'TOOL_CONTEXT_UNAVAILABLE' },
      },
      { type: 'text', text: '需要用户确认后才能继续。' },
      {
        type: 'final',
        sessionId,
        reason: { kind: 'completed' },
        text: '需要确认：要继续吗？',
      },
    ])
  }
} else if (scenario === 'blocked') {
  if (sessionIdArg) {
    await emit([
      { type: 'session', sessionId, cwd: process.cwd() },
      {
        type: 'final',
        sessionId,
        reason: { kind: 'completed' },
        text: `UNBLOCKED_OK:${input}`,
      },
    ])
  } else {
    await emit([
      { type: 'session', sessionId, cwd: process.cwd() },
      { type: 'text', text: '任务被策略阻塞，需要人工处理。' },
      {
        type: 'final',
        sessionId,
        reason: { kind: 'blocked' },
        text: '任务被策略阻塞，需要人工处理。',
      },
    ])
    process.exitCode = 1
  }
} else if (scenario === 'marker-waiting') {
  await emit([
    { type: 'session', sessionId, cwd: process.cwd() },
    {
      type: 'final',
      sessionId,
      reason: { kind: 'completed' },
      text: '我先检查了目录，但还需要日志路径。\nMYLULU_REPORT {"state":"waiting","question":"请提供日志文件路径"}',
    },
  ])
} else if (scenario === 'error-event') {
  await emit([
    { type: 'session', sessionId, cwd: process.cwd() },
    { type: 'error', message: 'sensitive-error-detail-must-not-persist' },
  ])
  process.exitCode = 1
} else if (scenario === 'error-final') {
  await emit([
    { type: 'session', sessionId, cwd: process.cwd() },
    {
      type: 'final',
      sessionId,
      reason: {
        kind: 'error',
        error: { code: 'UPSTREAM', message: 'sensitive-final-error' },
      },
      text: '',
    },
  ])
  process.exitCode = 1
} else if (scenario === 'hold-first') {
  if (sessionIdArg) {
    await emit([
      { type: 'session', sessionId, cwd: process.cwd() },
      {
        type: 'final',
        sessionId,
        reason: { kind: 'completed' },
        text: `SECOND_TURN_READY:${input}`,
      },
    ])
  } else {
    const holdMs = Number(process.env.FAKE_DSH_COMPUTER_HOLD_MS ?? '350')
    await write(line({ type: 'session', sessionId, cwd: process.cwd() }))
    await write(
      line({
        type: 'tool_call',
        callId: 'call-write-0',
        tool: 'write',
        input: { file_path: 'computer-dsh-ok.txt', content: 'COMPUTER_DSH_OK' },
      }),
    )
    await write(
      line({
        type: 'tool_result',
        callId: 'call-write-0',
        status: 'completed',
        result: 'Created file computer-dsh-ok.txt',
      }),
    )
    await delay(holdMs)
    await emit([
      { type: 'text', text: 'FIRST_TURN_READY' },
      {
        type: 'final',
        sessionId,
        reason: { kind: 'completed' },
        text: 'FIRST_TURN_READY',
      },
    ])
  }
} else {
  // ready: include write/edit tool calls so changedPaths can be derived.
  await emit([
    { type: 'session', sessionId, cwd: process.cwd() },
    {
      type: 'tool_call',
      callId: 'call-write-1',
      tool: 'write',
      input: { file_path: 'computer-dsh-ok.txt', content: 'COMPUTER_DSH_OK' },
    },
    {
      type: 'tool_result',
      callId: 'call-write-1',
      status: 'completed',
      result: 'Created file computer-dsh-ok.txt',
    },
    {
      type: 'tool_call',
      callId: 'call-edit-1',
      tool: 'edit',
      input: {
        file_path: 'summary.txt',
        old_string: 'old',
        new_string: 'new',
      },
    },
    {
      type: 'tool_result',
      callId: 'call-edit-1',
      status: 'completed',
      result: 'Updated file summary.txt',
    },
    { type: 'text', text: `处理完成：${input}` },
    {
      type: 'final',
      sessionId,
      reason: { kind: 'completed' },
      text: `FAKE_READY:${input}`,
    },
  ])
}
