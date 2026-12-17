import { createHash } from 'node:crypto'
import { readSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import { parentPort, workerData } from 'node:worker_threads'
import { AppError } from '../errors'
import { analyzeTxtChapters } from './outline'
import { assertChapterAnalysisNotCancelled } from './candidates'
import { parseChapterWorkerInput, type ChapterWorkerMessage, type ChapterWorkerResult } from './worker-protocol'
import { openChapterCanonical, openChapterStage } from './canonical-capability'

function post(message: ChapterWorkerMessage): void { parentPort?.postMessage(message) }
function run(value: unknown): ChapterWorkerResult {
  const input = parseChapterWorkerInput(value), flag = new Int32Array(input.cancellation)
  const signal = { get aborted() { return Atomics.load(flag, 0) !== 0 } }, check = () => assertChapterAnalysisNotCancelled(signal)
  const totalUnits = Math.max(1, input.contentLength * 2)
  let last = -1, lastAt = -Infinity
  const progress = (completedUnits: number, force = false) => {
    check()
    const now = performance.now()
    if (completedUnits !== last && (force || completedUnits === totalUnits || now - lastAt >= 50)) {
      post({ type: 'progress', completedUnits, totalUnits }); last = completedUnits; lastAt = now
    }
  }
  progress(0, true)
  const capability = input.stagedFile === undefined ? openChapterCanonical(input.userData, input.bookId)
    : openChapterStage(input.stagedFile, input.bookId)
  const { handle, source } = capability
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }), hash = createHash('sha256')
    const buffer = Buffer.allocUnsafe(64 * 1024), parts: string[] = []
    let position = 0, units = 0
    while (position < source.size) {
      check()
      const count = readSync(handle, buffer, 0, Math.min(buffer.length, source.size - position), position)
      if (!count) throw new Error('Canonical shortened')
      const bytes = buffer.subarray(0, count), part = decoder.decode(bytes, { stream: true })
      hash.update(bytes); parts.push(part); units += part.length; position += count
      if (units > input.contentLength) throw new Error('Canonical length changed')
      progress(units)
    }
    const tail = decoder.decode(); parts.push(tail); units += tail.length
    if (units !== input.contentLength || hash.digest('hex') !== input.contentHash) throw new Error('Canonical facts changed')
    progress(input.contentLength, true)
    const outline = analyzeTxtChapters(parts.join(''), { signal, reportProgress: (completed) => progress(input.contentLength + completed) })
    check(); capability.assertCurrent()
    progress(totalUnits, true)
    return Object.freeze({ bookId: input.bookId, contentHash: input.contentHash, outline, source })
  } finally { capability.close() }
}
try { post({ type: 'complete', result: run(workerData) }) } catch (error) {
  post({ type: error instanceof AppError && error.code === 'CANCELLED' ? 'cancelled' : 'failed' })
  process.exitCode = 1
} finally { parentPort?.close() }
