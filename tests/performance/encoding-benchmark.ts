import { parentPort, workerData } from 'node:worker_threads'
import { relocateEncodingAnchors } from '../../src/main/services/encoding-relocation'
import { encodingSample } from './encoding-sample'

export { encodingSample }

if (parentPort) {
  const { before, after, anchors } = workerData as ReturnType<typeof encodingSample>
  const start = performance.now()
  const matches = workerData.scalar
    ? anchors.flatMap(anchor => relocateEncodingAnchors(before, after, [anchor]))
    : relocateEncodingAnchors(before, after, anchors)
  parentPort.postMessage({ matches, matchMs: performance.now() - start })
  parentPort.close()
}
