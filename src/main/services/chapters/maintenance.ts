import { randomUUID } from 'node:crypto'
import type { TaskSnapshot } from '../../../shared/domain'
import type { SqliteChaptersRepository } from '../../db/chapters-repository'
import { AppError } from '../errors'
import { readPostImportWork } from '../import/post-processing'
import type { PostImportProcessor, PostImportQueue } from '../import/post-processing-queue'
import { IMPORT_DIRECTORY_ID } from '../import/workspace'
import type { LibraryRepositoryContract } from '../repository-contracts'
import { MAX_RETAINED_TASK_SNAPSHOTS, TaskCoordinator, TaskCoordinatorCapacityError } from '../tasks/coordinator'
import { MAX_INDEX_BOOK_PAGE } from '../search/index-facts'
import { TXT_CHAPTER_RULE_VERSION } from './scoring'

export interface ChapterMaintenanceReport {
  readonly state: 'completed' | 'cancelled' | 'failed'
  readonly visited: number
  readonly queued: number
  readonly ready: number
  readonly failed: number
  readonly unsupported: number
}
export interface ChapterMaintenanceBatch {
  readonly done: Promise<ChapterMaintenanceReport>
  readonly cancel: () => void
}
type ChapterFacts = Pick<SqliteChaptersRepository, 'getSnapshot'>
type BookFacts = Pick<LibraryRepositoryContract, 'get' | 'listIndexBookIds'>
type PendingQueue = Pick<PostImportQueue, 'getTask'>
const active = (task: TaskSnapshot | null): boolean => task !== null && task.finishedAt === null
function cancelled(): never { throw new AppError('CANCELLED', '章节维护已取消。') }

/** Missing-manifest and stale-rule recovery; the durable import outbox owns its own jobs. */
export class ChapterMaintenance {
  private readonly owned = new Set<string>()
  private batch: { readonly controller: AbortController; readonly handle: ChapterMaintenanceBatch } | null = null
  private disposed = false

  constructor(private readonly userData: string, private readonly library: BookFacts,
    private readonly chapters: ChapterFacts, private readonly processor: PostImportProcessor,
    private readonly coordinator: TaskCoordinator, private readonly pending: PendingQueue) {}

  private check(signal?: AbortSignal): void { if (this.disposed || signal?.aborted) cancelled() }

  startAll(): ChapterMaintenanceBatch {
    this.check()
    if (this.batch) throw new TaskCoordinatorCapacityError()
    const controller = new AbortController()
    const done = Promise.resolve().then(() => this.runAll(controller.signal)).finally(() => {
      if (this.batch?.controller === controller) this.batch = null
    })
    const handle = Object.freeze({ done, cancel: () => controller.abort() })
    this.batch = { controller, handle }
    return handle
  }

  private canEnqueue(): boolean {
    const snapshots = this.coordinator.list()
    return snapshots.length < MAX_RETAINED_TASK_SNAPSHOTS || snapshots.some((task) => task.finishedAt !== null)
  }

  private waitUntil<T>(read: () => T | undefined, signal?: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false, unsubscribe = () => undefined as void
      const finish = (value?: T, error = false) => {
        if (settled) return
        settled = true; unsubscribe(); signal?.removeEventListener('abort', abort)
        if (error) reject(new AppError('CANCELLED', '章节维护已取消。'))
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

  private async runAll(signal: AbortSignal): Promise<ChapterMaintenanceReport> {
    const counts = { visited: 0, queued: 0, ready: 0, failed: 0, unsupported: 0 }
    let state: ChapterMaintenanceReport['state'] = 'completed', afterId: string | null = null
    try {
      for (;;) {
        this.check(signal)
        const ids = await this.library.listIndexBookIds(afterId, MAX_INDEX_BOOK_PAGE)
        this.check(signal)
        if (!Array.isArray(ids) || ids.length > MAX_INDEX_BOOK_PAGE) throw new AppError('STORAGE_FAILED', '章节书籍分页无效。')
        let previous = afterId ?? ''
        for (const id of ids) {
          if (typeof id !== 'string' || !IMPORT_DIRECTORY_ID.test(id) || id <= previous) throw new AppError('STORAGE_FAILED', '章节书籍分页无效。')
          previous = id
        }
        if (!ids.length) break
        for (const id of ids) {
          this.check(signal); counts.visited++
          try {
            const facts = this.chapters.getSnapshot(id)
            if (facts.state === 'unsupported') { counts.unsupported++; continue }
            if (facts.analysis && facts.analysis.ruleVersion > TXT_CHAPTER_RULE_VERSION) {
              counts.failed++; continue
            }
            if (facts.state === 'ready') { counts.ready++; continue }
            const book = await this.library.get(id)
            this.check(signal)
            if (book.contentHash !== facts.contentHash || book.contentLength !== facts.contentLength) {
              counts.failed++; continue
            }
            const pending = await readPostImportWork(this.userData, book)
            this.check(signal)
            // The durable queue, started first, owns these jobs. Never race a second
            // replacement against an import task or hot-loop a failed pending item.
            if (pending?.pending.includes('analyze') || active(this.pending.getTask({ bookId: id, contentHash: facts.contentHash }, 'analyze'))) {
              counts.queued++; continue
            }
            let task: TaskSnapshot
            for (;;) {
              this.check(signal)
              try {
                const taskId = randomUUID(), job = Object.freeze({ bookId: id, contentHash: facts.contentHash })
                task = this.coordinator.enqueue({ id: taskId, type: 'analyze', analysisBook: job, execute: (context) => this.processor(job, context) })
                this.owned.add(taskId)
                break
              } catch (error) {
                if (!(error instanceof TaskCoordinatorCapacityError)) throw error
                await this.waitUntil(() => this.canEnqueue() ? true : undefined, signal)
              }
            }
            const taskId = task.id, stop = () => { this.coordinator.cancel(taskId) }
            signal.addEventListener('abort', stop, { once: true })
            if (signal.aborted) stop()
            const terminal = await this.waitUntil(() => {
              const current = this.coordinator.get(taskId)
              return active(current) ? undefined : current
            })
            signal.removeEventListener('abort', stop)
            this.owned.delete(taskId)
            if (terminal?.state === 'succeeded' && this.chapters.getSnapshot(id).state === 'ready') counts.ready++
            else counts.failed++
            this.check(signal)
          } catch (error) {
            if (signal.aborted || this.disposed) cancelled()
            counts.failed++
          }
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
  }
}
