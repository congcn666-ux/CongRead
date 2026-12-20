import { execFileSync } from 'node:child_process'
import { copyFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Worker, isMainThread, parentPort } from 'node:worker_threads'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import assert from 'node:assert/strict'

const root = new URL('../tests/performance/native/', import.meta.url)
const binary = new URL('target/release/encoding_lab.node', root)
if (isMainThread) {
  assert.ok(process.platform === 'win32' && process.arch === 'x64', 'This experiment targets Windows x64')
  for (const args of [['test', '--locked'], ['build', '--release', '--locked']]) {
    execFileSync('cargo', args, { cwd: fileURLToPath(root), windowsHide: true, stdio: 'inherit' })
  }
  copyFileSync(new URL('target/release/encoding_lab.dll', root), binary)
  const worker = new Worker(new URL(import.meta.url))
  let passed = false
  worker.once('message', value => { passed = value === 'ok' })
  const [code] = await once(worker, 'exit')
  assert.equal(code, 0)
  assert.ok(passed)
} else {
  const { Batch } = createRequire(import.meta.url)(fileURLToPath(binary))
  const bytes = value => Buffer.from(value, 'utf16le')
  const matcher = new Batch(['🌊海湾', '海湾', '山'].map(exact => ({
    exact: bytes(exact), prefix: bytes(''), suffix: bytes('。'),
  })))
  const text = bytes('风'.repeat(262143) + '🌊海湾。')
  assert.equal(matcher.step(text), false)
  assert.equal(matcher.step(text), true)
  assert.deepEqual(matcher.results(), [
    { offset: 262143, score: 3, tied: false },
    { offset: 262145, score: 3, tied: false },
    { score: 0, tied: false },
  ])
  parentPort.postMessage('ok')
}
