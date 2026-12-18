import { createHash } from 'node:crypto'
import type { BookFormat } from '../../../shared/domain'
import { isSearchIndexStatus, isSearchPage, parseSearchQuery, type SearchIndexStatus, type SearchPage, type SearchQuery } from '../../../shared/search'
import { AppError } from '../errors'
import type { LibraryRepositoryContract } from '../repository-contracts'
import type { PostImportQueue } from '../import/post-processing-queue'
import { IMPORT_DIRECTORY_ID } from '../import/workspace'
import { SearchCacheFiles, type CacheFile } from './cache-files'
import { MAX_INDEX_BOOK_PAGE } from './index-facts'
import { checkedSearchPage, filteredSearchPage, foldSearchEnglish, invalidQuery, matchesBookFilters, matchesBookNavigation, validateSearchBookFacts, type SearchFactSnapshot } from './query-book'
import { libraryGeneration, type LibraryBaseCoverage, type LibraryQueryEntry } from './query-library'
import { runLibrarySearchQueryWorker, runSearchQueryWorker, runSearchStatusWorker } from './query-worker-client'
import type { ChapterSearchSources } from './chapter-sources'

interface CacheView { readonly owner: SearchCacheFiles | null; readonly file: CacheFile | null; readonly status: SearchIndexStatus | null; readonly publishing?: true }
export interface SearchServiceOptions {
  readonly supportedFormats?: readonly BookFormat[]
  readonly queryRunner?: typeof runSearchQueryWorker
  readonly libraryQueryRunner?: typeof runLibrarySearchQueryWorker
  readonly chapters?: (bookId: string) => ChapterSearchSources
}
function sameFile(left: CacheFile, right: CacheFile): boolean {
  return left.filename === right.filename && (['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'] as const).every((key) =>
    left.identity[key] === right.identity[key])
}
function fileKey(file: CacheFile): string { return `${file.identity.dev}:${file.identity.ino}:${file.identity.mtimeNs}:${file.identity.ctimeNs}` }
function checkedStatus(status: SearchIndexStatus): SearchIndexStatus {
  if (!isSearchIndexStatus(status)) throw new AppError('STORAGE_FAILED', '索引状态暂不可用。')
  return Object.freeze(status)
}
function baseStatus(snapshot: SearchFactSnapshot): SearchIndexStatus {
  return { schemaVersion: 1, bookId: snapshot.book.id, contentHash: snapshot.book.contentHash, state: 'unindexed', staleReason: null,
    indexedContentHash: null, indexVersion: null, updatedAt: null, taskId: null, errorCode: null }
}
function unavailable(status: SearchIndexStatus): SearchPage {
  return Object.freeze({ schemaVersion: 1, state: 'unavailable', total: null, items: Object.freeze([]), nextCursor: null, indexGeneration: null,
    coverage: Object.freeze({ indexedBooks: 0, pendingBooks: status.state !== 'failed' && status.state !== 'unsupported' ? 1 : 0,
      failedBooks: status.state === 'failed' ? 1 : 0, unsupportedBooks: status.state === 'unsupported' ? 1 : 0 }) })
}
function includes(snapshot: SearchFactSnapshot, query: SearchQuery): boolean {
  return matchesBookFilters(snapshot.book, query.filters)
}

/** Current facts + immutable cache capability + real worker. No cached metadata becomes fact. */
export class SearchService {
  private readonly active = new Set<AbortController>()
  private readonly failures = new Map<string, string>()
  private readonly runner: typeof runSearchQueryWorker
  private readonly libraryRunner: typeof runLibrarySearchQueryWorker
  private disposed = false
  constructor(private readonly userData: string,
    private readonly library: Pick<LibraryRepositoryContract, 'getSearchSnapshot'> & Partial<Pick<LibraryRepositoryContract, 'listIndexBookIds'>>,
    private readonly workerFile: string, private readonly tasks?: Pick<PostImportQueue, 'getTask'>, private readonly options: SearchServiceOptions = {}) {
    this.runner = options.queryRunner ?? runSearchQueryWorker
    this.libraryRunner = options.libraryQueryRunner ?? runLibrarySearchQueryWorker
  }
  private check(signal?: AbortSignal): void {
    if (this.disposed || signal?.aborted) throw new AppError('CANCELLED', '搜索已取消。')
  }
  private async snapshot(id: string): Promise<SearchFactSnapshot> {
    this.check()
    if (typeof id !== 'string' || !IMPORT_DIRECTORY_ID.test(id)) invalidQuery()
    const value = await this.library.getSearchSnapshot(id)
    this.check(); validateSearchBookFacts(value.book)
    if (value.book.id !== id || !Number.isSafeInteger(value.contentLength) || value.contentLength < 0) invalidQuery()
    const chapters = value.book.format === 'txt' ? this.options.chapters?.(id) : undefined
    if (chapters && (chapters.bookId !== id || chapters.contentHash !== value.book.contentHash || chapters.contentLength !== value.contentLength)) invalidQuery()
    const book = { ...value.book, ...(chapters ? { chapterRevision: chapters.revision } : {}),
      tagIds: Object.freeze([...value.book.tagIds].sort()) }
    validateSearchBookFacts(book)
    return Object.freeze({ contentLength: value.contentLength, book: Object.freeze(book) })
  }
  private overlay(snapshot: SearchFactSnapshot, status: SearchIndexStatus, file: CacheFile | null): SearchIndexStatus {
    if (status.state === 'unsupported') return checkedStatus(status)
    const task = this.tasks?.getTask({ bookId: snapshot.book.id, contentHash: snapshot.book.contentHash }, 'index')
    if (task && ['queued', 'running', 'cancelling'].includes(task.state)) return checkedStatus({ ...status,
      state: task.state === 'queued' ? 'queued' : 'indexing', staleReason: null, taskId: task.id, errorCode: null })
    if (task?.state === 'failed') return checkedStatus({ ...status, state: 'failed', staleReason: null, taskId: null, errorCode: task.errorCode ?? 'WORKER_FAILED' })
    const failed = this.failures.get(`${snapshot.book.id}:${snapshot.book.contentHash}`)
    if (failed && file && failed === fileKey(file)) return checkedStatus({ ...status, state: 'failed', staleReason: null,
      taskId: null, errorCode: 'STORAGE_FAILED' })
    return checkedStatus(status)
  }
  private async cache(snapshot: SearchFactSnapshot, signal: AbortSignal, readStatus: boolean,
    lease: { release?: () => void }): Promise<CacheView> {
    const empty = baseStatus(snapshot)
    if (!(this.options.supportedFormats ?? ['txt']).includes(snapshot.book.format)) return { owner: null, file: null,
      status: checkedStatus({ ...empty, state: 'unsupported' }) }
    try {
      const owner = await SearchCacheFiles.open(this.userData)
      this.check(signal)
      const release = owner.tryReadPublished(snapshot.book.id)
      if (!release) return { owner, file: null, status: null, publishing: true }
      lease.release = release
      const file = await owner.inspectPublished(snapshot.book.id)
      if (!file) return { owner, file: null, status: checkedStatus(empty) }
      // A query worker returns status with its page; do not start a redundant metadata-only worker.
      if (!readStatus) return { owner, file, status: null }
      const status = await runSearchStatusWorker(this.workerFile, file, snapshot.book, { signal })
      const after = await owner.inspectPublished(snapshot.book.id)
      if (!after || !sameFile(file, after)) throw new AppError('STORAGE_FAILED', '索引快照已变更。')
      return { owner, file, status }
    } catch (error) {
      this.check(signal)
      if (error instanceof AppError && error.code === 'CANCELLED') throw error
      return { owner: null, file: null, status: checkedStatus({ ...empty, state: 'failed', errorCode: 'STORAGE_FAILED' }) }
    }
  }
  async getStatus(bookId: string): Promise<SearchIndexStatus> {
    this.check()
    if (this.active.size >= 2) throw new AppError('STORAGE_FAILED', '搜索正在进行，请稍后重试。')
    const controller = new AbortController(); this.active.add(controller)
    const lease: { release?: () => void } = {}
    try {
      const snapshot = await this.snapshot(bookId)
      const cache = await this.cache(snapshot, controller.signal, true, lease)
      const latest = await this.snapshot(bookId)
      if (JSON.stringify(latest) !== JSON.stringify(snapshot)) invalidQuery()
      const status = this.overlay(snapshot, cache.status ?? baseStatus(snapshot), cache.file)
      if (cache.publishing && status.state !== 'indexing' && status.state !== 'queued') throw new AppError('STORAGE_FAILED', '索引正在发布，请稍后重试。')
      return status
    } finally { lease.release?.(); this.active.delete(controller) }
  }
  private async listAllBookIds(signal: AbortSignal): Promise<string[]> {
    if (!this.library.listIndexBookIds) throw new AppError('STORAGE_FAILED', '当前书库暂不支持全书库搜索。')
    const ids: string[] = []
    let afterId: string | null = null
    for (let page = 0; page < 500; page += 1) {
      this.check(signal)
      const batch = await this.library.listIndexBookIds(afterId, MAX_INDEX_BOOK_PAGE)
      this.check(signal)
      if (batch.length === 0) break
      ids.push(...batch)
      if (batch.length < MAX_INDEX_BOOK_PAGE) break
      afterId = batch[batch.length - 1]!
    }
    return ids
  }
  private async queryLibrary(query: SearchQuery, signal: AbortSignal): Promise<SearchPage> {
    const supported = this.options.supportedFormats ?? ['txt']
    const ids = query.filters.bookIds && query.filters.bookIds.length > 0
      ? [...query.filters.bookIds].filter(id => IMPORT_DIRECTORY_ID.test(id)).sort()
      : await this.listAllBookIds(signal)
    const snapshots = new Map<string, SearchFactSnapshot>()
    const entries: LibraryQueryEntry[] = []
    const leases: Array<() => void> = []
    let pendingBooks = 0
    let failedBooks = 0
    let unsupportedBooks = 0

    try {
      let owner: SearchCacheFiles | null = null
      let cacheNames: ReadonlySet<string> | null = null
      let cacheUnavailable = false
      let processed = 0
      for (const id of ids) {
        if (processed > 0 && processed % 64 === 0) {
          await new Promise<void>(resolve => setImmediate(resolve))
        }
        processed += 1
        this.check(signal)
        let snap: SearchFactSnapshot
        try {
          snap = await this.snapshot(id)
        } catch (error) {
          if (error instanceof AppError && error.code === 'BOOK_NOT_FOUND') continue
          throw error
        }
        if (!includes(snap, query)) continue
        if (!supported.includes(snap.book.format)) {
          unsupportedBooks += 1
          continue
        }
        if (cacheUnavailable) {
          failedBooks += 1
          continue
        }
        if (!owner) {
          try {
            owner = await SearchCacheFiles.open(this.userData)
            cacheNames = await owner.listDirectoryNames()
          } catch (error) {
            this.check(signal)
            if (error instanceof AppError && error.code === 'CANCELLED') throw error
            cacheUnavailable = true
            failedBooks += 1
            continue
          }
          this.check(signal)
        }
        const release = owner.tryReadPublished(id)
        if (!release) {
          pendingBooks += 1
          continue
        }
        let file: CacheFile | null = null
        try {
          file = await owner.inspectPublishedInRoot(id, cacheNames!)
        } catch {
          release()
          failedBooks += 1
          continue
        }
        if (!file) {
          release()
          const overlaid = this.overlay(snap, baseStatus(snap), null)
          if (overlaid.state === 'failed') failedBooks += 1
          else pendingBooks += 1
          continue
        }
        const failedKey = this.failures.get(`${snap.book.id}:${snap.book.contentHash}`)
        if (failedKey && failedKey === fileKey(file)) {
          release()
          failedBooks += 1
          continue
        }
        const task = this.tasks?.getTask({ bookId: snap.book.id, contentHash: snap.book.contentHash }, 'index')
        leases.push(release)
        snapshots.set(snap.book.id, snap)
        entries.push({
          filename: file.filename,
          dev: String(file.identity.dev),
          ino: String(file.identity.ino),
          book: snap.book,
          ...(task?.state === 'failed' ? { taskFailed: true } : {}),
        })
      }
      if (owner && entries.length > 0) {
        try {
          await owner.assertRoot()
        } catch (error) {
          this.check(signal)
          if (error instanceof AppError && error.code === 'CANCELLED') throw error
          failedBooks += entries.length
          entries.length = 0
        }
      }

      const baseCoverage: LibraryBaseCoverage = { pendingBooks, failedBooks, unsupportedBooks }
      const generation = libraryGeneration(entries, baseCoverage)
      if (entries.length === 0) {
        if (query.cursor !== null) invalidQuery()
        if (pendingBooks + failedBooks + unsupportedBooks > 0) {
          return checkedSearchPage({
            schemaVersion: 1, state: 'unavailable', items: [], total: null, nextCursor: null, indexGeneration: null,
            coverage: { indexedBooks: 0, pendingBooks, failedBooks, unsupportedBooks },
          })
        }
        return checkedSearchPage({
          schemaVersion: 1, state: 'ready', items: [], total: 0, nextCursor: null, indexGeneration: generation,
          coverage: { indexedBooks: 0, pendingBooks: 0, failedBooks: 0, unsupportedBooks: 0 },
          groups: { byBook: [], byField: [], truncatedBooks: false },
        })
      }

      const { sort: _sort, ...request } = query
      const page = await this.libraryRunner(this.workerFile, entries, request, baseCoverage, generation, { signal })
      this.check(signal)
      if (!isSearchPage(page) || page.items.length > query.pageSize || page.items.some(item => {
        const snap = snapshots.get(item.bookId)
        return !snap || item.locator.format !== snap.book.format || item.matchLength !== query.keyword.length ||
          !query.filters.fields.includes(item.field) ||
          foldSearchEnglish(item.snippet.text.slice(item.snippet.highlight.start, item.snippet.highlight.end)) !== foldSearchEnglish(query.keyword) ||
          (item.locator.format === 'txt' && item.locator.offset > snap.contentLength)
      }) || (page.groups && (
        page.groups.byBook.some(group => !snapshots.has(group.bookId)) ||
        page.groups.byField.some(group => !query.filters.fields.includes(group.field))
      ))) {
        throw new AppError('STORAGE_FAILED', '搜索结果暂不可用。')
      }
      return page
    } finally {
      for (const release of leases) release()
    }
  }
  async query(input: unknown, options: { readonly signal?: AbortSignal } = {}): Promise<SearchPage> {
    let query: SearchQuery
    try { query = parseSearchQuery(input) } catch { return invalidQuery() }
    this.check(options.signal)
    if (this.active.size >= 2) throw new AppError('STORAGE_FAILED', '搜索正在进行，请稍后重试。')
    const controller = new AbortController(), abort = () => controller.abort()
    this.active.add(controller); options.signal?.addEventListener('abort', abort, { once: true })
    if (options.signal?.aborted) abort()
    if (query.scope.kind === 'library') {
      try {
        return await this.queryLibrary(query, controller.signal)
      } finally {
        options.signal?.removeEventListener('abort', abort)
        this.active.delete(controller)
      }
    }
    const lease: { release?: () => void } = {}
    try {
      const snapshot = await this.snapshot(query.scope.bookId)
      this.check(controller.signal)
      if (!includes(snapshot, query)) {
        return filteredSearchPage(snapshot.book, query, createHash('sha256').update(JSON.stringify(snapshot)).digest('hex'))
      }
      const cache = await this.cache(snapshot, controller.signal, false, lease)
      this.check(controller.signal)
      if (JSON.stringify(await this.snapshot(snapshot.book.id)) !== JSON.stringify(snapshot)) invalidQuery()
      this.check(controller.signal)
      if (!cache.file || !cache.owner) {
        if (query.cursor !== null) invalidQuery()
        if (cache.publishing) return unavailable(baseStatus(snapshot))
        return unavailable(this.overlay(snapshot, cache.status ?? baseStatus(snapshot), cache.file))
      }
      try {
        const { sort: _sort, ...request } = query
        const result = await this.runner(this.workerFile, cache.file, snapshot.book, request, { signal: controller.signal })
        this.check(controller.signal)
        const latest = await this.snapshot(snapshot.book.id), after = await cache.owner.inspectPublished(snapshot.book.id)
        this.check(controller.signal)
        if (JSON.stringify(latest) !== JSON.stringify(snapshot) || !after || !sameFile(cache.file, after)) invalidQuery()
        if (!isSearchIndexStatus(result.status) || result.status.bookId !== snapshot.book.id || result.status.contentHash !== snapshot.book.contentHash ||
          !isSearchPage(result.page) || !matchesBookNavigation(result.page, snapshot.book, query) ||
          result.page.items.length > query.pageSize || result.page.items.some((item) =>
            item.bookId !== snapshot.book.id || item.locator.format !== snapshot.book.format || item.matchLength !== query.keyword.length ||
            !query.filters.fields.includes(item.field) ||
            foldSearchEnglish(item.snippet.text.slice(item.snippet.highlight.start, item.snippet.highlight.end)) !== foldSearchEnglish(query.keyword) ||
            (item.locator.format === 'txt' && item.locator.offset > snapshot.contentLength))) {
          throw new AppError('STORAGE_FAILED', '搜索结果暂不可用。')
        }
        this.failures.delete(`${snapshot.book.id}:${snapshot.book.contentHash}`)
        if (result.page.state === 'unavailable') return unavailable(this.overlay(snapshot, result.status, cache.file))
        return result.page
      } catch (error) {
        this.check(controller.signal)
        if (error instanceof AppError && (error.code === 'INVALID_REQUEST' || error.code === 'CANCELLED' || error.code === 'BOOK_NOT_FOUND')) throw error
        const key = `${snapshot.book.id}:${snapshot.book.contentHash}`
        this.failures.delete(key); this.failures.set(key, fileKey(cache.file))
        while (this.failures.size > 100) this.failures.delete(this.failures.keys().next().value!)
        return unavailable(checkedStatus({ ...(cache.status ?? baseStatus(snapshot)), state: 'failed', staleReason: null,
          errorCode: 'STORAGE_FAILED', taskId: null }))
      }
    } finally { lease.release?.(); options.signal?.removeEventListener('abort', abort); this.active.delete(controller) }
  }
  dispose(): void { this.disposed = true; for (const controller of this.active) controller.abort() }
}
