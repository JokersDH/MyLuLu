import fs from 'node:fs'

const scenario = process.env.FAKE_DSH_SCENARIO ?? 'success-split'
const reportPath = process.env.FAKE_DSH_REPORT
const chunks: Buffer[] = []
for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk))
const input = Buffer.concat(chunks).toString('utf8')
const argv = process.argv.slice(2)

function option(name: string): string | undefined {
  const index = argv.indexOf(name)
  return index >= 0 ? argv[index + 1] : undefined
}

if (reportPath) {
  fs.writeFileSync(
    reportPath,
    JSON.stringify({
      pid: process.pid,
      cwd: process.cwd(),
      argv,
      input,
      leakedEnvKeys: Object.keys(process.env).filter(
        (key) => key.startsWith('FEISHU_') || key.startsWith('LARK_'),
      ),
      dshHome: process.env.DSH_HOME,
      dshProfile: process.env.DSH_PROFILE,
      inheritedHarnessSession: process.env.DSH_SESSION_ID ?? null,
      inheritedProfileDir: process.env.DSH_PROFILE_DIR ?? null,
    }),
  )
}

const sessionId = option('--session-id') ?? 'session-fake-1'
const line = (value: unknown): string => `${JSON.stringify(value)}\n`
const write = (value: string): Promise<void> =>
  new Promise((resolve, reject) => {
    process.stdout.write(value, (error) => (error ? reject(error) : resolve()))
  })
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

if (scenario === 'timeout') {
  process.on('SIGTERM', () => {})
  await write(line({ type: 'session', sessionId, cwd: process.cwd() }))
  setInterval(() => {}, 1000)
} else if (scenario === 'missing-final') {
  await write(line({ type: 'session', sessionId, cwd: process.cwd() }))
} else if (scenario === 'missing-session') {
  await write(line({ type: 'final', text: input }))
} else if (scenario === 'empty-final') {
  await write(line({ type: 'session', sessionId, cwd: process.cwd() }))
  await write(line({ type: 'final', text: ' \n\t ' }))
} else if (scenario === 'error-event') {
  await write(line({ type: 'session', sessionId, cwd: process.cwd() }))
  await write(line({ type: 'error', message: 'sensitive-error-detail' }))
} else if (scenario === 'exit-nonzero') {
  await write(line({ type: 'session', sessionId, cwd: process.cwd() }))
  await write(line({ type: 'final', text: input }))
  process.exitCode = 1
} else if (scenario === 'session-mismatch') {
  await write(line({ type: 'session', sessionId: 'session-other', cwd: process.cwd() }))
  await write(line({ type: 'final', text: input }))
} else if (scenario === 'invalid-json') {
  await write(line({ type: 'session', sessionId, cwd: process.cwd() }))
  await write('this is not json\n')
  await write(line({ type: 'final', text: input }))
} else if (scenario === 'worker-write') {
  fs.writeFileSync('dsh-worker-output.txt', 'DSH_WORKER_OK\n', 'utf8')
  await write(line({ type: 'session', sessionId, cwd: process.cwd() }))
  await write(line({ type: 'final', text: `完成：${input}` }))
} else {
  const session = line({ type: 'session', sessionId, cwd: process.cwd() })
  await write(session.slice(0, 13))
  await delay(10)
  await write(session.slice(13))
  await write(
    [
      JSON.stringify({ type: 'status', phase: 'turn_start' }),
      JSON.stringify({ type: 'thinking', text: 'ignored' }),
      JSON.stringify({ type: 'text', text: 'intermediate' }),
      JSON.stringify({ type: 'status', phase: 'turn_end', reason: { kind: 'completed' } }),
    ].join('\n') + '\n',
  )
  await delay(5)
  const final = JSON.stringify({ type: 'final', text: input })
  await write(final.slice(0, 17))
  await delay(5)
  await write(final.slice(17))
}
