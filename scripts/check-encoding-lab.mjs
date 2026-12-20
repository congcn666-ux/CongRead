import assert from 'node:assert/strict'
import { once } from 'node:events'
import { Worker } from 'node:worker_threads'
import { buildLab, binary } from './encoding-lab.mjs'

const { file, encodingSample } = await buildLab()
const locator = offset => ({ schemaVersion: 1, format: 'txt', offset })
const anchor = (start, end) => ({
  id: String(start), kind: end === undefined ? 'bookmark' : 'note', orphaned: false,
  start: locator(start), end: end === undefined ? null : locator(end),
})
async function run(data, engine, options = {}) {
  const worker = new Worker(file, { workerData: { ...data, engine, binary, ...options } })
  const messages = []
  worker.on('message', value => messages.push(value))
  const [code] = await once(worker, 'exit')
  assert.equal(code, 0)
  assert.equal(messages.length, 1)
  return messages[0].matches
}
const before = '甲🌊e\u0301海湾。乙'
const anchors = [anchor(0), anchor(2, 4), anchor(1, 2), anchor(3, 5), anchor(1, 3),
  anchor(0, 2), anchor(before.length), anchor(99), anchor(4, 2), { ...anchor(2), orphaned: true }]
const samples = [
  { before, after: '😀' + before, anchors },
  { before, after: before, anchors },
  { before, after: '', anchors },
  { before, after: '前'.repeat(262142) + before, anchors },
  { before: 'aaa', after: 'aaaa', anchors: [anchor(0, 2), anchor(1, 3)] },
  { before: 'a\ud800b', after: 'ba\ud800b', anchors: [anchor(1, 2)] },
  { before: '前文引用后文', after: '引用后文。前文引用后文', anchors: [anchor(2, 4)] },
  encodingSample(12),
]
for (const sample of samples) {
  const reference = await run(sample, 'scalar')
  for (const engine of ['batch', 'rust']) assert.deepEqual(await run(sample, engine), reference)
}
const data = encodingSample(32)
await assert.rejects(run(data, 'rust', { binary: binary + '.missing' }), /Cannot find module/)
await assert.rejects(run({ before: '长'.repeat(33000), after: '短', anchors: [anchor(0, 33000)] },
  'rust'), /Invalid quote batch/)
const worker = new Worker(file, { workerData: { ...data, engine: 'rust', binary, pauseAfterChunk: true } })
const [message] = await once(worker, 'message')
assert.equal(message, 'chunk')
assert.equal(await worker.terminate(), 1)
assert.deepEqual(await run(data, 'rust'), await run(data, 'batch'))
console.log('Matched', samples.length, 'fixtures, load error, input limit, cancellation and retry')
