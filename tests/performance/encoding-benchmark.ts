import { parentPort, workerData } from 'node:worker_threads'
import { createRequire } from 'node:module'
import { prepareEncodingAnchors, relocateEncodingAnchors } from '../../src/main/services/encoding-relocation'
import type { EncodingMatch } from '../../src/shared/encoding'
import { encodingSample } from './encoding-sample'

export { encodingSample }

type Data = ReturnType<typeof encodingSample>
type Hit = { offset?: number; score: number; tied: boolean }

function nativeMatches({ before, after, anchors }: Data): EncodingMatch[] {
  const { Batch } = createRequire(__filename)(workerData.binary)
  const bytes = (value: string) => Buffer.from(value, 'utf16le')
  const prepared = anchors.map(prepareEncodingAnchors(before, after))
  const queries = prepared.flatMap(item => 'context' in item ? [{
    exact: bytes(item.context.exact), prefix: bytes(item.context.prefix), suffix: bytes(item.context.suffix),
  }] : [])
  const hits: Hit[] = []
  if (queries.length) {
    const batch = new Batch(queries)
    const input = bytes(after)
    while (!batch.step(input)) {
      if (workerData.pauseAfterChunk) {
        parentPort!.postMessage('chunk')
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000)
      }
    }
    hits.push(...batch.results())
  }
  let index = 0
  return prepared.map((item, i) => {
    if ('status' in item) return item
    const { id, kind, start, end } = anchors[i]!
    const { offset, score, tied } = hits[index++]!
    const confidence = score / 4
    if (offset === undefined || tied) {
      return { id, kind, status: tied ? 'ambiguous' : 'missing', confidence, start: null, end: null }
    }
    const shift = offset - item.from
    return { id, kind, status: 'found', confidence, start: start.offset + shift, end: end ? end.offset + shift : null }
  })
}

if (parentPort) {
  const { before, after, anchors } = workerData as Data
  const start = performance.now()
  const matches = workerData.engine === 'rust' ? nativeMatches(workerData)
    : workerData.engine === 'scalar' ? anchors.flatMap(anchor => relocateEncodingAnchors(before, after, [anchor]))
    : relocateEncodingAnchors(before, after, anchors)
  parentPort.postMessage(workerData.desktop ? matches : { matches, matchMs: performance.now() - start })
  parentPort.close()
}
