import assert from 'node:assert/strict'
import { once } from 'node:events'
import { Worker } from 'node:worker_threads'
import { binary, buildLab } from './encoding-lab.mjs'

const { file, encodingSample } = await buildLab()
const shape = process.argv[2] ?? 'shared'
assert.ok(['shared', 'varied', 'dense'].includes(shape))
const data = encodingSample(128, shape)
const expected = data.anchors.map(({ id, kind, start }) => ({
  id, kind, start: start.offset + data.shift, end: null, confidence: 1, status: 'found',
}))

async function run(engine) {
  const start = performance.now()
  const worker = new Worker(file, { workerData: { ...data, engine, binary } })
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
    const engines = process.argv.includes('--rust') ? ['scalar', 'batch', 'rust'] : ['scalar', 'batch']
    const pivot = round % engines.length
    for (const engine of [...engines.slice(pivot), ...engines.slice(0, pivot)]) {
      const timing = await run(engine)
      console.log(JSON.stringify({ shape, engine, round, bytes: Buffer.byteLength(data.before), count, echoMs, ...timing }))
    }
  }
} finally { await echo.terminate() }
