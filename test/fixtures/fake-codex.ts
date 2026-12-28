import fs from 'node:fs'

const scenario = process.env.FAKE_CODEX_SCENARIO ?? 'success'
const reportPath = process.env.FAKE_CODEX_REPORT
const argv = process.argv.slice(2)
const outputOption = argv.indexOf('--output-last-message')
const outputPath = outputOption >= 0 ? argv[outputOption + 1] : undefined

const chunks: Buffer[] = []
for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk))
const input = Buffer.concat(chunks).toString('utf8')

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
      orcaBackgroundLaunch: process.env.ORCA_BACKGROUND_LAUNCH ?? null,
      dshSessionId: process.env.DSH_SESSION_ID ?? null,
    }),
  )
}

if (scenario === 'success') {
  fs.writeFileSync('worker-output.txt', 'edited by fake codex', 'utf8')
  if (outputPath) fs.writeFileSync(outputPath, `完成：${input}`, 'utf8')
} else if (scenario === 'large-result') {
  if (outputPath) fs.writeFileSync(outputPath, '长'.repeat(13_000), 'utf8')
} else if (scenario === 'no-result') {
  // Deliberately complete without writing the last-message file.
} else if (scenario === 'fail') {
  process.stderr.write('sensitive-codex-stderr-detail')
  process.exitCode = 7
} else if (scenario === 'hang') {
  setInterval(() => {}, 1000)
} else if (scenario === 'ignore-term') {
  process.on('SIGTERM', () => {})
  setInterval(() => {}, 1000)
} else {
  process.stderr.write('unknown fake codex scenario')
  process.exitCode = 2
}
