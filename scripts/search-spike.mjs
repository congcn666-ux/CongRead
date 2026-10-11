import { build } from 'vite'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
if (args.length && !(args.length === 1 && args[0] === '--packaged')) throw new Error('Usage: npm run test:search-spike -- [--packaged]')
if (args[0] === '--packaged') {
  if (process.platform !== 'win32') throw new Error('Packaged spike currently supports Windows only')
  const executable = path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe')
  const directory = mkdtempSync(path.join(tmpdir(), 'congread-search-launch-'))
  const token = randomUUID()
  const filename = path.join(directory, `congread-search-${token}.json`)
  const env = { ...process.env, TMP: directory, TEMP: directory,
    CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: directory, CONGREAD_SEARCH_SPIKE_TOKEN: token }
  delete env.ELECTRON_RUN_AS_NODE
  try {
    const code = await new Promise((resolve, reject) => {
      const child = spawn(executable, [], { env, windowsHide: true, stdio: 'ignore' })
      let timedOut = false
      const timeout = setTimeout(() => { timedOut = true; child.kill() }, 60_000)
      child.once('error', (error) => { clearTimeout(timeout); reject(error) })
      child.once('close', (status) => {
        clearTimeout(timeout)
        if (timedOut) reject(new Error('Packaged search spike timed out'))
        else resolve(status)
      })
    })
    const report = JSON.parse(readFileSync(filename, 'utf8'))
    if (code !== 0 || !report.passed || !report.runtime?.isPackaged || !report.runtime?.asar) throw new Error('Packaged search spike failed')
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
} else {
const output = path.join(root, '.vite', 'search-spike')
await build({ root, configFile: false, logLevel: 'warn', build: {
  ssr: path.join(root, 'src/main/services/search/fts-spike.ts'), outDir: output, emptyOutDir: true,
  rollupOptions: { output: { format: 'cjs', entryFileNames: 'spike.cjs' } },
} })
const { runSearchSpike } = createRequire(import.meta.url)(path.join(output, 'spike.cjs'))
const report = runSearchSpike()
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
if (!report.passed) process.exitCode = 1
}
