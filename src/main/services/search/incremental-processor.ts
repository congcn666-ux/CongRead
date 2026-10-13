import { MAX_BOOK_BYTES, MAX_CANONICAL_TEXT_UNITS } from '../../../shared/models'
import { isSearchHash, isSearchIdentifier, isSearchLocator, isSearchText } from '../../../shared/search'
import { AppError } from '../errors'
import { IMPORT_DIRECTORY_ID } from '../import/workspace'
import type { TaskExecutionContext } from '../tasks/coordinator'
import { SearchCacheFiles } from './cache-files'
import { parseSearchFieldUpdate, type SearchFieldUpdate } from './contracts'
import { runIndexWorker } from './worker-client'
import type { IndexWorkerInput } from './worker-protocol'

export interface IncrementalFactStamp {
  readonly bookId: string
  readonly contentHash: string
  readonly contentLength: number
  readonly format: 'txt'
  /** Stable revision of all relevant committed facts, not an index-derived value. */
  readonly revision: string
}
export interface IncrementalIndexSource {
  capture(update: SearchFieldUpdate, signal: AbortSignal): Promise<{
    readonly facts: IncrementalFactStamp
    readonly documents: IndexWorkerInput['documents']
  }>
  /** Must synchronously re-read/validate committed fact revision at the publication gate. */
  isCurrent(facts: IncrementalFactStamp): boolean
}
function invalid(): never { throw new AppError('INVALID_REQUEST', '搜索增量请求无效。') }
function cancelled(): never { throw new AppError('CANCELLED', '索引任务已取消或书籍事实已变化。') }

/** Main-only interface for post-commit feature mutations; never accepts Renderer cache writes. */
export function createIncrementalIndexProcessor(userData: string, workerFile: string, source: IncrementalIndexSource,
  options: { readonly runWorker?: typeof runIndexWorker } = {}) {
  const runWorker = options.runWorker ?? runIndexWorker
  return async (input: SearchFieldUpdate, context: TaskExecutionContext): Promise<void> => {
    const update = parseSearchFieldUpdate(input)
    if (!IMPORT_DIRECTORY_ID.test(update.bookId)) invalid()
    if (context.signal.aborted) cancelled()
    const captured = await source.capture(update, context.signal), facts = captured.facts
    if (!facts || facts.bookId !== update.bookId || facts.contentHash !== update.contentHash || facts.format !== 'txt' ||
      !Number.isSafeInteger(facts.contentLength) || facts.contentLength < 0 || facts.contentLength > MAX_CANONICAL_TEXT_UNITS || !isSearchHash(facts.revision)) invalid()
    const stamp: IncrementalFactStamp = Object.freeze({ bookId: facts.bookId, contentHash: facts.contentHash,
      contentLength: facts.contentLength, format: 'txt', revision: facts.revision })
    if (!Array.isArray(captured.documents) || captured.documents.length > 65_536) invalid()
    let units = 0, encoded = 0, bodies = 0
    const unique = new Set<string>()
    const documents = Object.freeze(captured.documents.map(({ field, source: logical }) => {
      if (!update.fields.includes(field) || !logical || logical.bookId !== stamp.bookId || !isSearchIdentifier(logical.id) ||
        !isSearchLocator(logical.locator) || logical.locator.format !== 'txt' || logical.locator.offset > stamp.contentLength ||
        typeof logical.text !== 'string' || logical.text.length > MAX_CANONICAL_TEXT_UNITS || !isSearchText(logical.text)) invalid()
      const key = `${field}:${logical.id}`
      if (unique.has(key)) invalid()
      unique.add(key)
      if (field === 'body' && (++bodies !== 1 || logical.locator.offset !== 0 || logical.text.length !== stamp.contentLength)) invalid()
      units += logical.text.length
      const document = Object.freeze({ field, source: Object.freeze({ id: logical.id, bookId: logical.bookId, text: logical.text,
        locator: Object.freeze({ ...logical.locator, ...(logical.locator.quote ? { quote: Object.freeze({ ...logical.locator.quote }) } : {}) }) }) })
      encoded += Buffer.byteLength(JSON.stringify(document), 'utf8')
      if (units > 4 * MAX_BOOK_BYTES || encoded > 128 * 1024 * 1024) invalid()
      return document
    }))
    if (bodies !== (update.fields.includes('body') ? 1 : 0)) invalid()
    const current = () => {
      if (context.signal.aborted || source.isCurrent(stamp) !== true) cancelled()
    }
    current()
    const cache = await SearchCacheFiles.open(userData), previous = await cache.inspectPublished(update.bookId)
    if (!previous) throw new AppError('STORAGE_FAILED', '书籍尚无可增量更新的索引，请先重建。')
    const workspace = await cache.create(update.bookId, update.contentHash)
    try {
      await workspace.seedFrom(previous, context.signal)
      current()
      const reserved = await workspace.assertOwned()
      await runWorker(workerFile, { schemaVersion: 1, filename: workspace.filename, dev: String(reserved.dev), ino: String(reserved.ino),
        bookId: update.bookId, contentHash: update.contentHash, documents, update }, context.signal,
      (completedUnits, totalUnits) => {
        if (!context.reportProgress({ completedUnits, totalUnits })) cancelled()
      })
      current()
      await workspace.publish(() => { current(); return context.enterCommit() }, previous)
      if (!context.enterFinalize()) throw new AppError('STORAGE_FAILED', '索引任务未完成。')
    } finally { await workspace.cleanup() }
  }
}
