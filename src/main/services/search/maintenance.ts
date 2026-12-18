import { randomUUID } from 'node:crypto'
import type { BookFormat, TaskSnapshot } from '../../../shared/domain'
import type { EpubBookStore } from '../../formats'
import { AppError } from '../errors'
import type { PostImportJob, PostImportProcessor } from '../import/post-processing-queue'
import { IMPORT_DIRECTORY_ID } from '../import/workspace'
import type { LibraryRepositoryContract } from '../repository-contracts'
import { MAX_RETAINED_TASK_SNAPSHOTS, TaskCoordinator, TaskCoordinatorCapacityError, type TaskExecutionContext } from '../tasks/coordinator'
import { MAX_INDEX_BOOK_PAGE } from './index-facts'
import { createRebuildIndexProcessor } from './rebuild-processor'
import { verifyPublishedSearchCache } from './verify-cache'
import type { ChapterSearchSources } from './chapter-sources'
import { createMetadataIncrementalIndexSource, createIncrementalIndexProcessor } from './incremental-processor'
import { SearchCacheFiles } from './cache-files'
import { ReadOnlySearchConnection } from './read-only-connection'
import { SearchRepository } from './repository'

export type SearchMaintenanceMode = 'check' | 'rebuild'
export interface SearchMaintenanceReport {
  readonly state: 'completed' | 'cancelled' | 'failed'
  readonly visited: number
  readonly succeeded: number
  readonly failed: number
  readonly unsupported: number
  readonly cancelled: number
}
export interface SearchMaintenanceBatch {
  readonly done: Promise<SearchMaintenanceReport>
  readonly cancel: () => void
}
type FactsRepository = Pick<LibraryRepositoryContract, 'getIndexFactSnapshot' | 'getForImportRecovery' | 'listIndexBookIds'>
interface Association { readonly id: string; readonly hash: string; readonly mode: SearchMaintenanceMode }
const active = (task: TaskSnapshot | null): boolean => task !== null && task.finishedAt === null
function cancelled(): never { throw new AppError('CANCELLED', '索引维护已取消。') }
function validateMode(mode: SearchMaintenanceMode): void {
  if (mode !== 'check' && mode !== 'rebuild') throw new AppError('INVALID_REQUEST', '索引维护请求无效。')
}

/** Main-only; one child at a time per batch, no parent task occupying a coordinator slot. */
export class SearchMaintenance {
  private readonly latest = new Map<string, Association>()
  private readonly owned = new Set<string>()
  private readonly rebuild: PostImportProcessor
  private readonly verify: typeof verifyPublishedSearchCache
  private readonly refreshMetadata: ReturnType<typeof createIncrementalIndexProcessor> | null
  private readonly unsubscribe: () => void
  private batch: { readonly controller: AbortController; readonly handle: SearchMaintenanceBatch } | null = null
  private disposed = false

  constructor(private readonly userData: string, private readonly library: FactsRepository,
    private readonly workerFile: string, private readonly coordinator: TaskCoordinator,
    private readonly options: { readonly rebuild?: PostImportProcessor; readonly verify?: typeof verifyPublishedSearchCache;
      readonly chapters?: (bookId: string) => ChapterSearchSources;
      readonly supportedFormats?: readonly BookFormat[];
      readonly epubStore?: EpubBookStore } = {}) {
    this.rebuild = options.rebuild ?? createRebuildIndexProcessor(userData, library, workerFile,
      { chapters: options.chapters, supportedFormats: options.supportedFormats, epubStore: options.epubStore })
    this.verify = options.verify ?? verifyPublishedSearchCache
    this.refreshMetadata = options.chapters ? createIncrementalIndexProcessor(userData, workerFile,
      createMetadataIncrementalIndexSource(library, options.chapters), { retainPrevious: true }) : null
    this.unsubscribe = coordinator.subscribe((snapshots) => {
      const retained = new Map(snapshots.map((snapshot) => [snapshot.id, snapshot]))
      for (const id of this.owned) if (!active(retained.get(id) ?? null)) this.owned.delete(id)
      for (const [bookId, association] of this.latest) if (!retained.has(association.id)) this.latest.delete(bookId)
    })
  }

  getTask(job: PostImportJob, type: 'index' | 'analyze'): TaskSnapshot | null {
    const association = this.latest.get(job.bookId)
    return type === 'index' && association?.hash === job.contentHash ? this.coordinator.get(association.id) : null
  }
  private check(signal?: AbortSignal): void { if (this.disposed || signal?.aborted) cancelled() }
  private previous(bookId: string): TaskSnapshot | null {
    const association = this.latest.get(bookId)
    return association ? this.coordinator.get(association.id) : null
  }

  enqueue(bookId: string, mode: SearchMaintenanceMode = 'rebuild'): TaskSnapshot {
    this.check(); validateMode(mode)
    if (typeof bookId !== 'string' || !IMPORT_DIRECTORY_ID.test(bookId)) throw new AppError('INVALID_REQUEST', '书籍标识无效。')
    const facts = this.library.getIndexFactSnapshot(bookId)
    if (!(this.options.supportedFormats ?? ['txt']).includes(facts.format)) throw new AppError('UNSUPPORTED_FILE', '此格式暂不支持索引维护。')
    const previous = this.previous(bookId), association = this.latest.get(bookId)
    if (active(previous)) {
      if (association?.hash === facts.contentHash && (mode === 'check' || association.mode === 'rebuild')) return previous!
      throw new TaskCoordinatorCapacityError()
    }
    const id = randomUUID(), job = Object.freeze({ bookId, contentHash: facts.contentHash })
    const snapshot = this.coordinator.enqueue({ id, type: 'index', totalUnits: 9,
      execute: (context) => this.execute(job, mode, context) })
    this.owned.add(id)
    this.latest.set(bookId, { id, hash: facts.contentHash, mode })
    return snapshot
  }

  cancelForTrash(bookId: string): void {
    const task = this.previous(bookId)
    if (task?.finishedAt === null) this.coordinator.cancel(task.id)
  }

  private async execute(job: PostImportJob, mode: SearchMaintenanceMode, context: TaskExecutionContext): Promise<void> {
    this.check(context.signal)
    const facts = this.library.getIndexFactSnapshot(job.bookId)
    if (!(this.options.supportedFormats ?? ['txt']).includes(facts.format)) throw new AppError('UNSUPPORTED_FILE', '此格式暂不支持索引维护。')
    const isEpub = facts.format === 'epub'
    const chapters = !isEpub ? this.options.chapters?.(job.bookId) : undefined
    if (chapters && (chapters.bookId !== facts.id || chapters.contentHash !== facts.contentHash ||
      chapters.contentLength !== facts.contentLength)) cancelled()
    const current = (checkLifecycle = true) => {
      if (checkLifecycle) this.check(context.signal)
      if (facts.contentHash !== job.contentHash || this.library.getIndexFactSnapshot(job.bookId).revision !== facts.revision) cancelled()
      if (chapters && this.options.chapters?.(job.bookId).revision !== chapters.revision) cancelled()
    }
    const progress = (completedUnits: number) => {
      if (!context.reportProgress({ completedUnits, totalUnits: 9 })) cancelled()
    }
    current(); progress(0)
    if (mode === 'check' && isEpub) {
      let ready = false
      try {
        const cache = await SearchCacheFiles.open(this.userData)
        const published = await cache.inspectPublished(job.bookId)
        if (published) {
          const reader = new ReadOnlySearchConnection(published.filename)
          try {
            ready = new SearchRepository(reader, { readOnly: true }).getStatus({ id: facts.id, contentHash: facts.contentHash }).state === 'ready'
          } finally { reader.close() }
        }
      } catch { /* Damaged EPUB cache will be rebuilt below. */ }
      current()
      if (ready) {
        progress(9)
        if (!context.enterFinalize()) cancelled()
        current(false)
        return
      }
    }
    if (mode === 'check' && !isEpub) {
      let healthy = false
      try {
        healthy = await this.verify(this.userData, this.workerFile, facts, context.signal, (phase) => progress(phase), chapters) !== null
      } catch (error) {
        current()
        if (error instanceof AppError && error.code === 'CANCELLED') throw error
        // A damaged or outdated cache is rebuildable; facts are never repaired here.
      }
      current()
      if (healthy) {
        progress(9)
        if (!context.enterFinalize()) cancelled()
        current(false)
        return
      }
    }
    current(); progress(3)
    if (mode === 'check' && !isEpub && this.refreshMetadata) {
      let enteredCommit = false
      try {
        const cache = await SearchCacheFiles.open(this.userData)
        const published = await cache.inspectPublished(job.bookId)
        if (published) {
          const reader = new ReadOnlySearchConnection(published.filename)
          let generation: string, title: string
          try {
            generation = new SearchRepository(reader, { readOnly: true }).getGeneration()
            const row = reader.run(db => db.prepare(
              "SELECT body FROM search_chunks WHERE book_id=? AND field='title' AND length(body)<=1000 LIMIT 1"
            ).get(job.bookId))
            title = typeof row?.body === 'string' ? row.body : facts.title
          } finally { reader.close() }
          // Check the previous title before replacement. Publication verifies the new facts.
          current()
          if (await this.verify(this.userData, this.workerFile, { ...facts, title }, context.signal, () => progress(3))) {
            current()
            await this.refreshMetadata({ bookId: job.bookId, contentHash: facts.contentHash,
              expectedContentHash: facts.contentHash, expectedGeneration: generation,
              fields: [
                ...(title !== facts.title ? ['title' as const] : []),
                ...(chapters?.author ? ['author' as const] : []),
                'chapter',
                ...(chapters?.bookmarks ? ['bookmark' as const] : []),
                ...(chapters?.marks ? ['note' as const] : []),
                ...(chapters?.tags ? ['tag' as const] : []),
              ] }, {
              signal: context.signal,
              reportProgress: () => context.reportProgress({ completedUnits: 3, totalUnits: 9 }),
              enterCommit: () => { enteredCommit = true; current(); return context.enterCommit() },
              enterFinalize: () => { progress(9); return context.enterFinalize() },
            })
            current(false)
            return
          }
        }
      } catch (error) {
        if (enteredCommit || error instanceof AppError && error.code === 'CANCELLED') throw error
        current()
        // Old schemas and damaged body/title require a full repair; no incremental publication occurred.
      }
    }
    await this.rebuild(job, { signal: context.signal,
      reportProgress: (value) => context.reportProgress({ ...value, completedUnits: 3 + value.completedUnits, totalUnits: 9 }),
      enterCommit: context.enterCommit, enterFinalize: context.enterFinalize })
    current(false)
  }

  startAll(mode: SearchMaintenanceMode = 'check'): SearchMaintenanceBatch {
    this.check(); validateMode(mode)
    if (this.batch) throw new TaskCoordinatorCapacityError()
    const controller = new AbortController()
    // Start after the handle is installed, including the empty-library case.
    const done = Promise.resolve().then(() => this.runAll(mode, controller.signal)).finally(() => {
      if (this.batch?.controller === controller) this.batch = null
    })
    const handle = Object.freeze({ done, cancel: () => controller.abort() })
    this.batch = { controller, handle }
    return handle
  }

  private canEnqueue(bookId: string): boolean {
    const snapshots = this.coordinator.list()
    return !active(this.previous(bookId)) &&
      (snapshots.length < MAX_RETAINED_TASK_SNAPSHOTS || snapshots.some((snapshot) => snapshot.finishedAt !== null))
  }
  /** Subscriptions are immediately replayed; clean up even if the first replay already resolves. */
  private waitUntil<T>(read: () => T | undefined, signal?: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false, unsubscribe = () => undefined as void
      const finish = (value: T | undefined, error = false) => {
        if (settled) return
        settled = true; unsubscribe(); signal?.removeEventListener('abort', abort)
        if (error) reject(new AppError('CANCELLED', '索引维护已取消。'))
        else resolve(value!)
      }
      const abort = () => finish(undefined, true)
      signal?.addEventListener('abort', abort, { once: true })
      if (signal?.aborted) abort()
      if (!settled) unsubscribe = this.coordinator.subscribe(() => {
        const value = read()
        if (value !== undefined) finish(value)
      })
      if (settled) unsubscribe()
    })
  }
  private async runAll(mode: SearchMaintenanceMode, signal: AbortSignal): Promise<SearchMaintenanceReport> {
    const counts = { visited: 0, succeeded: 0, failed: 0, unsupported: 0, cancelled: 0 }
    let state: SearchMaintenanceReport['state'] = 'completed', afterId: string | null = null
    try {
      for (;;) {
        this.check(signal)
        const ids = await this.library.listIndexBookIds(afterId, MAX_INDEX_BOOK_PAGE)
        this.check(signal)
        if (!Array.isArray(ids) || ids.length > MAX_INDEX_BOOK_PAGE) throw new AppError('STORAGE_FAILED', '索引书籍分页无效。')
        let previousId = afterId ?? ''
        for (const id of ids) {
          if (typeof id !== 'string' || !IMPORT_DIRECTORY_ID.test(id) || id <= previousId) throw new AppError('STORAGE_FAILED', '索引书籍分页无效。')
          previousId = id
        }
        if (!ids.length) break
        for (const id of ids) {
          this.check(signal); counts.visited++
          let task: TaskSnapshot
          try {
            for (;;) {
              this.check(signal)
              try { task = this.enqueue(id, mode); break } catch (error) {
                if (!(error instanceof TaskCoordinatorCapacityError)) throw error
                await this.waitUntil(() => this.canEnqueue(id) ? true : undefined, signal)
              }
            }
          } catch (error) {
            if (signal.aborted || this.disposed) { counts.cancelled++; cancelled() }
            if (error instanceof AppError && error.code === 'UNSUPPORTED_FILE') counts.unsupported++
            else counts.failed++
            continue
          }
          const cancel = () => { this.coordinator.cancel(task.id) }
          signal.addEventListener('abort', cancel, { once: true })
          if (signal.aborted) cancel()
          // Do not abandon an in-flight commit, nor report cancellation before workers have settled.
          const terminal = await this.waitUntil(() => {
            const latest = this.coordinator.get(task.id)
            return active(latest) ? undefined : latest
          })
          signal.removeEventListener('abort', cancel)
          if (terminal?.state === 'succeeded') counts.succeeded++
          else if (terminal?.state === 'cancelled') counts.cancelled++
          else counts.failed++
          this.check(signal)
        }
        afterId = ids.at(-1)!
      }
    } catch { state = signal.aborted || this.disposed ? 'cancelled' : 'failed' }
    return Object.freeze({ state, ...counts })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true; this.batch?.controller.abort()
    for (const id of [...this.owned]) this.coordinator.cancel(id)
    this.unsubscribe()
  }
}
