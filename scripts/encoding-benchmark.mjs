import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import { build } from 'vite'

const outDir = path.resolve('.vite/encoding-benchmark')
await build({ configFile: false, logLevel: 'silent', build: {
  ssr: path.resolve('tests/performance/encoding-benchmark.ts'), outDir, emptyOutDir: true,
  rollupOptions: { output: { format: 'cjs', entryFileNames: 'worker.cjs' } },
} })
const file = path.join(outDir, 'worker.cjs')
const { encodingSample } = createRequire(import.meta.url)(file)
const shape = process.argv[2] ?? 'shared'
assert.ok(['shared', 'varied', 'dense'].includes(shape))
const data = encodingSample(128, shape)
const expected = data.anchors.map(({ id, kind, start }) => ({
  id, kind, start: start.offset + data.shift, end: null, confidence: 1, status: 'found',
}))

async function run(scalar) {
  const start = performance.now()
  const worker = new Worker(file, { workerData: { ...data, scalar } })
  const created = performance.now()
  let result
  worker.once('message', value => { result = value })
  const [code] = await once(worker, 'exit')
  const totalMs = performance.now() - start
  assert.equal(code, 0)
  assert.deepEqual(result.matches, expected)
  return { constructorMs: created - start, matchMs: result.matchMs, totalMs }
}

// The echo only returns the anchor count. This isolates warm input cloning
// from new-worker startup and from the matching algorithm.
const echo = new Worker(`
  const { parentPort } = require('node:worker_threads')
  parentPort.on('message', data => parentPort.postMessage(data.anchors.length))
`, { eval: true })
try {
  await once(echo, 'online')
  for (let round = 0; round <= 5; round++) {
    const start = performance.now()
    echo.postMessage(data)
    const [count] = await once(echo, 'message')
    const echoMs = performance.now() - start
    assert.equal(count, expected.length)
    for (const scalar of round % 2 ? [true, false] : [false, true]) {
      const timing = await run(scalar)
      console.log(JSON.stringify({ shape, scalar, round, bytes: Buffer.byteLength(data.before), count, echoMs, ...timing }))
    }
  }
} finally { await echo.terminate() }
