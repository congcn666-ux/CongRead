import { lstatSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { parentPort, workerData } from 'node:worker_threads'
import { parseSearchQuery } from '../../../shared/search'
import { AppError } from '../errors'
import { IMPORT_DIRECTORY_ID } from '../import/workspace'
import { MAX_SEARCH_CACHE_BYTES } from './cache-files'
import { invalidQuery, validateSearchBookFacts } from './query-book'
import { queryCachedLibrary, type LibraryQueryEntry } from './query-library'
import { ReadOnlySearchConnection } from './read-only-connection'
import { SearchRepository } from './repository'
import type { QueryWorkerMessage, QueryWorkerPayload } from './query-worker-protocol'

function verifyCacheDirectory(directory: string): string {
  if (typeof directory !== 'string' || !path.isAbsolute(directory) || directory !== path.resolve(directory) ||
    path.basename(directory) !== 'search-cache') throw new Error('Invalid cache capability')
  const root = path.parse(directory).root
  let current = root
  for (const part of directory.slice(root.length).split(path.sep)) {
    if (!part) continue
    current = path.join(current, part)
    if (lstatSync(current).isSymbolicLink()) throw new Error('Invalid cache capability')
  }
  const canonical = realpathSync(directory)
  if ((process.platform === 'win32' ? canonical.toLowerCase() : canonical) !==
    (process.platform === 'win32' ? directory.toLowerCase() : directory)) throw new Error('Invalid cache capability')
  return directory
}
function inspectFileInVerifiedDirectory(input: Pick<LibraryQueryEntry, 'filename' | 'dev' | 'ino' | 'book'>, verifiedDirectory: string): void {
  if (typeof input.filename !== 'string' || !IMPORT_DIRECTORY_ID.test(input.book.id) ||
    path.dirname(input.filename) !== verifiedDirectory ||
    path.basename(input.filename) !== `${input.book.id}.sqlite`) throw new Error('Invalid cache capability')
  const file = lstatSync(input.filename, { bigint: true })
  if (file.isSymbolicLink() || !file.isFile() || file.nlink !== 1n || String(file.dev) !== input.dev || String(file.ino) !== input.ino ||
    file.size < 100n || file.size > BigInt(MAX_SEARCH_CACHE_BYTES)) throw new Error('Invalid cache capability')
  for (const suffix of ['-journal', '-wal', '-shm']) {
    try { lstatSync(input.filename + suffix) } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') continue
      throw error
    }
    throw new Error('Invalid cache sidecar')
  }
}
function inspectCapability(input: Pick<LibraryQueryEntry, 'filename' | 'dev' | 'ino' | 'book'>): void {
  if (typeof input.filename !== 'string' || !path.isAbsolute(input.filename) || input.filename !== path.resolve(input.filename)) {
    throw new Error('Invalid cache capability')
  }
  const verifiedDirectory = verifyCacheDirectory(path.dirname(input.filename))
  inspectFileInVerifiedDirectory(input, verifiedDirectory)
}
function run(input: QueryWorkerPayload): QueryWorkerMessage {
  if (!input || input.schemaVersion !== 1) invalidQuery()
  if (input.mode === 'library') {
    let query
    try { query = parseSearchQuery(input.query) } catch { return invalidQuery() }
    if (query.scope.kind !== 'library' || !Array.isArray(input.entries)) invalidQuery()
    const verifiedDirectory = input.entries.length > 0 ? verifyCacheDirectory(path.dirname(input.entries[0]!.filename)) : null
    const inspectEntry = verifiedDirectory
      ? (entry: LibraryQueryEntry) => inspectFileInVerifiedDirectory(entry, verifiedDirectory)
      : inspectCapability
    return {
      type: 'library-result',
      page: queryCachedLibrary(input.entries, query, input.baseCoverage, input.generation, inspectEntry),
    }
  }
  validateSearchBookFacts(input.book)
  if (input.mode !== undefined && input.mode !== 'query' && input.mode !== 'status') invalidQuery()
  if (input.mode !== 'status') {
    let query
    try { query = parseSearchQuery(input.query) } catch { return invalidQuery() }
    if (query.scope.kind !== 'book' || query.scope.bookId !== input.book.id) invalidQuery()
  }
  inspectCapability(input)
  const connection = new ReadOnlySearchConnection(input.filename)
  let result: QueryWorkerMessage
  try {
    const repository = new SearchRepository(connection, { readOnly: true })
    result = input.mode === 'status' ? { type: 'status', status: repository.getStatus(input.book) }
      : { type: 'result', page: repository.queryBook(input.book, input.query), status: repository.getStatus(input.book) }
  } finally { connection.close() }
  inspectCapability(input)
  return result
}
try { parentPort?.postMessage(run(workerData as QueryWorkerPayload)) } catch (error) {
  const message: QueryWorkerMessage = { type: 'failed', code: error instanceof AppError && error.code === 'INVALID_REQUEST' ? 'INVALID_REQUEST' : 'STORAGE_FAILED' }
  parentPort?.postMessage(message)
  process.exitCode = 1
} finally { parentPort?.close() }
