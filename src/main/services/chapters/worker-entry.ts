import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, type BigIntStats } from 'node:fs'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { parentPort, workerData } from 'node:worker_threads'
import { AppError } from '../errors'
import { IMPORT_INTENT_FILE, IMPORT_OWNER_FILE } from '../import/workspace'
import { analyzeTxtChapters } from './outline'
import { assertChapterAnalysisNotCancelled } from './candidates'
import { MAX_CHAPTER_CANONICAL_BYTES, parseChapterWorkerInput, type ChapterWorkerMessage, type ChapterWorkerResult } from './worker-protocol'

function post(message: ChapterWorkerMessage): void { parentPort?.postMessage(message) }
function same(a: BigIntStats, b: BigIntStats): boolean {
  return (['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'] as const).every((key) => a[key] === b[key])
}
function inspect(filename: string, kind: 'file' | 'directory'): BigIntStats {
  const root = path.parse(filename).root
  let current = root, result = lstatSync(root, { bigint: true })
  if (!result.isDirectory() || result.isSymbolicLink()) throw new Error('Invalid canonical capability')
  const parts = filename.slice(root.length).split(path.sep).filter(Boolean)
  for (let index = 0; index < parts.length; index += 1) {
    current = path.join(current, parts[index]); result = lstatSync(current, { bigint: true })
    if (result.isSymbolicLink() || (index < parts.length - 1 && !result.isDirectory())) throw new Error('Invalid canonical capability')
  }
  const canonical = realpathSync(filename)
  if ((process.platform === 'win32' ? canonical.toLowerCase() : canonical) !==
    (process.platform === 'win32' ? filename.toLowerCase() : filename) ||
    (kind === 'file' ? !result.isFile() || result.nlink !== 1n : !result.isDirectory())) throw new Error('Invalid canonical capability')
  return result
}
function settled(directory: string): void {
  for (const name of [IMPORT_OWNER_FILE, IMPORT_INTENT_FILE]) {
    try { lstatSync(path.join(directory, name)) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    throw new Error('Unsettled import')
  }
}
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
  const directory = path.join(input.userData, 'books', input.bookId), filename = path.join(directory, 'content.txt')
  const folder = inspect(directory, 'directory'); settled(directory)
  const before = inspect(filename, 'file')
  if (before.size > BigInt(MAX_CHAPTER_CANONICAL_BYTES)) throw new Error('Canonical limit')
  const handle = openSync(filename, constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK))
  try {
    if (!same(before, fstatSync(handle, { bigint: true }))) throw new Error('Canonical changed')
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }), hash = createHash('sha256')
    const buffer = Buffer.allocUnsafe(64 * 1024), parts: string[] = []
    let position = 0, units = 0
    while (position < Number(before.size)) {
      check()
      const count = readSync(handle, buffer, 0, Math.min(buffer.length, Number(before.size) - position), position)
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
    check(); settled(directory)
    const afterFolder = inspect(directory, 'directory')
    if (folder.dev !== afterFolder.dev || folder.ino !== afterFolder.ino ||
      !same(before, inspect(filename, 'file')) || !same(before, fstatSync(handle, { bigint: true }))) throw new Error('Canonical changed')
    progress(totalUnits, true)
    return Object.freeze({ bookId: input.bookId, contentHash: input.contentHash, outline, source: Object.freeze({
      dev: String(before.dev), ino: String(before.ino), size: Number(before.size), mtimeNs: String(before.mtimeNs),
      ctimeNs: String(before.ctimeNs), folderDev: String(folder.dev), folderIno: String(folder.ino),
    }) })
  } finally { closeSync(handle) }
}
try { post({ type: 'complete', result: run(workerData) }) } catch (error) {
  post({ type: error instanceof AppError && error.code === 'CANCELLED' ? 'cancelled' : 'failed' })
  process.exitCode = 1
} finally { parentPort?.close() }
