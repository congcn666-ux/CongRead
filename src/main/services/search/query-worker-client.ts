import { Worker } from 'node:worker_threads'
import { parseSearchQuery, type SearchIndexStatus, type SearchPage } from '../../../shared/search'
import { AppError } from '../errors'
import type { CacheFile } from './cache-files'
import { foldSearchEnglish, invalidQuery, matchesBookNavigation, validateSearchBookFacts, type SearchBookFacts } from './query-book'
import type { LibraryBaseCoverage, LibraryQueryEntry } from './query-library'
import { isQueryWorkerMessage, type QueryWorkerMessage, type QueryWorkerPayload } from './query-worker-protocol'

export interface QueryWorkerResult { readonly page: SearchPage; readonly status: SearchIndexStatus }
function failed(): AppError { return new AppError('STORAGE_FAILED', '搜索暂不可用，请重建索引后重试。') }
function validStatus(status: SearchIndexStatus, book: SearchBookFacts): boolean {
  return status.bookId === book.id && status.contentHash === book.contentHash && ['ready', 'stale', 'unindexed'].includes(status.state)
}
function capability(cache: CacheFile, book: SearchBookFacts) {
  return { schemaVersion: 1 as const, filename: cache.filename, dev: String(cache.identity.dev), ino: String(cache.identity.ino),
    book: { ...book, tagIds: [...book.tagIds] } }
}
async function runReadOnlyWorker(workerFile: string, payload: QueryWorkerPayload, signal?: AbortSignal): Promise<Exclude<QueryWorkerMessage, { type: 'failed' }>> {
  if (signal?.aborted) throw new AppError('CANCELLED', '搜索已取消。')
  return new Promise((resolve, reject) => {
    let worker: Worker
    try { worker = new Worker(workerFile, { workerData: payload, resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 32 } }) }
    catch { reject(failed()); return }
    let message: QueryWorkerMessage | undefined, failure = false
    const abort = () => { void worker.terminate() }, fail = () => { failure = true; void worker.terminate() }
    const timeout = setTimeout(fail, 15_000)
    worker.on('error', fail)
    worker.on('message', (value: unknown) => { if (message || !isQueryWorkerMessage(value)) fail(); else message = value })
    worker.once('exit', (code) => {
      clearTimeout(timeout); signal?.removeEventListener('abort', abort)
      if (signal?.aborted) reject(new AppError('CANCELLED', '搜索已取消。'))
      else if (!failure && message?.type === 'failed' && message.code === 'INVALID_REQUEST') {
        reject(new AppError('INVALID_REQUEST', '搜索请求无效或分页已过期，请重新搜索。'))
      } else if (code !== 0 || failure || !message || message.type === 'failed') reject(failed())
      else resolve(message)
    })
    signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) abort()
  })
}
export async function runSearchStatusWorker(workerFile: string, cache: CacheFile, book: SearchBookFacts,
  options: { readonly signal?: AbortSignal } = {}): Promise<SearchIndexStatus> {
  validateSearchBookFacts(book)
  const message = await runReadOnlyWorker(workerFile, { ...capability(cache, book), mode: 'status' }, options.signal)
  if (message.type !== 'status' || !validStatus(message.status, book)) throw failed()
  return message.status
}
export async function runSearchQueryWorker(workerFile: string, cache: CacheFile, book: SearchBookFacts,
  input: unknown, options: { readonly signal?: AbortSignal } = {}): Promise<QueryWorkerResult> {
  validateSearchBookFacts(book)
  let query
  try { query = parseSearchQuery(input) } catch { return invalidQuery() }
  if (query.scope.kind !== 'book' || query.scope.bookId !== book.id) invalidQuery()
  const { sort: _sort, ...request } = query
  const message = await runReadOnlyWorker(workerFile, { ...capability(cache, book), query: request }, options.signal)
  if (message.type !== 'result' || !validStatus(message.status, book)) throw failed()
  const { page, status } = message
  if (!matchesBookNavigation(page, book, query) || page.items.length > query.pageSize || page.items.some((item) => item.bookId !== book.id || item.locator.format !== book.format ||
    item.matchLength !== query.keyword.length || !query.filters.fields.includes(item.field) ||
    foldSearchEnglish(item.snippet.text.slice(item.snippet.highlight.start, item.snippet.highlight.end)) !== foldSearchEnglish(query.keyword))) throw failed()
  return { page, status }
}
export async function runLibrarySearchQueryWorker(
  workerFile: string,
  entries: readonly LibraryQueryEntry[],
  input: unknown,
  baseCoverage: LibraryBaseCoverage,
  generation: string,
  options: { readonly signal?: AbortSignal } = {},
): Promise<SearchPage> {
  let query
  try { query = parseSearchQuery(input) } catch { return invalidQuery() }
  if (query.scope.kind !== 'library') invalidQuery()
  const { sort: _sort, ...request } = query
  const byId = new Map(entries.map(entry => [entry.book.id, entry.book]))
  const message = await runReadOnlyWorker(workerFile, {
    schemaVersion: 1,
    mode: 'library',
    query: request,
    entries: entries.map(entry => ({
      filename: entry.filename,
      dev: entry.dev,
      ino: entry.ino,
      book: { ...entry.book, tagIds: [...entry.book.tagIds] },
      ...(entry.taskFailed ? { taskFailed: true } : {}),
    })),
    baseCoverage,
    generation,
  }, options.signal)
  if (message.type !== 'library-result') throw failed()
  const { page } = message
  if (page.items.length > query.pageSize || page.items.some(item => {
    const book = byId.get(item.bookId)
    return !book || item.locator.format !== book.format || item.matchLength !== query.keyword.length ||
      !query.filters.fields.includes(item.field) ||
      foldSearchEnglish(item.snippet.text.slice(item.snippet.highlight.start, item.snippet.highlight.end)) !== foldSearchEnglish(query.keyword)
  })) throw failed()
  return page
}
