import { parentPort, workerData } from 'node:worker_threads'
import { relocateEncodingAnchors } from '../../src/main/services/encoding-relocation'
import { encodingSample } from './encoding-sample'

export { encodingSample }

type Data = ReturnType<typeof encodingSample>

if (parentPort) {
  const { before, after, anchors } = workerData as Data
  const start = performance.now()
  const matches = workerData.engine === 'scalar'
    ? anchors.flatMap(anchor => relocateEncodingAnchors(before, after, [anchor]))
    : relocateEncodingAnchors(before, after, anchors)
  parentPort.postMessage(workerData.desktop ? matches : { matches, matchMs: performance.now() - start })
  parentPort.close()
}
