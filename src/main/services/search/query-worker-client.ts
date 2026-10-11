import { Worker } from 'node:worker_threads'
import { parseSearchQuery, type SearchIndexStatus, type SearchPage } from '../../../shared/search'
import { AppError } from '../errors'
import type { CacheFile } from './cache-files'
import { foldSearchEnglish, invalidQuery, validateSearchBookFacts, type SearchBookFacts } from './query-book'
import { isQueryWorkerMessage, type QueryWorkerInput } from './query-worker-protocol'

export interface QueryWorkerResult { readonly page: SearchPage; readonly status: SearchIndexStatus }
export async function runSearchQueryWorker(workerFile: string, cache: CacheFile, book: SearchBookFacts,
  input: unknown, options: { readonly signal?: AbortSignal } = {}): Promise<QueryWorkerResult> {
  validateSearchBookFacts(book)
  let query
  try { query = parseSearchQuery(input) } catch { return invalidQuery() }
  if (query.scope.kind !== 'book' || query.scope.bookId !== book.id) invalidQuery()
  if (options.signal?.aborted) throw new AppError('CANCELLED', '搜索已取消。')
  const { sort: _sort, ...request } = query
  const payload: QueryWorkerInput = { schemaVersion: 1, filename: cache.filename,
    dev: String(cache.identity.dev), ino: String(cache.identity.ino),
    book: { ...book, tagIds: [...book.tagIds] }, query: request }
  return new Promise((resolve, reject) => {
    let worker: Worker
    try {
      worker = new Worker(workerFile, { workerData: payload,
        resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 32 } })
    } catch { reject(new AppError('STORAGE_FAILED', '搜索暂不可用，请重建索引后重试。')); return }
    let result: QueryWorkerResult | undefined, failed = false, invalid = false, received = false
    const abort = () => { void worker.terminate() }
    const fail = () => { failed = true; void worker.terminate() }
    const timeout = setTimeout(fail, 15_000)
    worker.on('error', fail)
    worker.on('message', (message: unknown) => {
      if (received || !isQueryWorkerMessage(message)) { fail(); return }
      received = true
      if (message.type === 'failed') { failed = true; invalid = message.code === 'INVALID_REQUEST'; return }
      const { page, status } = message
      if (status.bookId !== book.id || status.contentHash !== book.contentHash ||
        !['ready', 'stale', 'unindexed'].includes(status.state) || page.items.length > query.pageSize ||
        page.items.some((item) => item.bookId !== book.id || item.locator.format !== book.format ||
          item.matchLength !== query.keyword.length || !query.filters.fields.includes(item.field) ||
          foldSearchEnglish(item.snippet.text.slice(item.snippet.highlight.start, item.snippet.highlight.end)) !== foldSearchEnglish(query.keyword))) {
        fail(); return
      }
      result = { page, status }
    })
    worker.once('exit', (code) => {
      clearTimeout(timeout); options.signal?.removeEventListener('abort', abort)
      if (options.signal?.aborted) reject(new AppError('CANCELLED', '搜索已取消。'))
      else if (invalid) reject(new AppError('INVALID_REQUEST', '搜索请求无效或分页已过期，请重新搜索。'))
      else if (code !== 0 || failed || !result) reject(new AppError('STORAGE_FAILED', '搜索暂不可用，请重建索引后重试。'))
      else resolve(result)
    })
    options.signal?.addEventListener('abort', abort, { once: true })
    if (options.signal?.aborted) abort()
  })
}
