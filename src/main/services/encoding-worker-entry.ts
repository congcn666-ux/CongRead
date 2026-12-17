import { parentPort, workerData } from 'node:worker_threads'
import type { EncodingAnchor } from '../../shared/encoding'
import { relocateEncodingAnchors } from './encoding-relocation'

const { before, after, anchors }: { before: string, after: string, anchors: readonly EncodingAnchor[] } = workerData
if (!parentPort) throw new Error('Missing encoding worker parent port')
parentPort.postMessage(relocateEncodingAnchors(before, after, anchors))
parentPort.close()
