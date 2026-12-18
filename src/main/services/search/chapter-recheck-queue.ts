import type { TaskSnapshot } from '../../../shared/domain'
import type { PostImportJob, PostImportQueue } from '../import/post-processing-queue'
import { IMPORT_DIRECTORY_ID } from '../import/workspace'
import type { LibraryRepositoryContract } from '../repository-contracts'
import { MAX_RETAINED_TASK_SNAPSHOTS, TaskCoordinatorCapacityError, type TaskCoordinator } from '../tasks/coordinator'
import { MAX_INDEX_BOOK_PAGE } from './index-facts'
import type { SearchMaintenance } from './maintenance'

export const MAX_PENDING_CHAPTER_RECHECKS = MAX_INDEX_BOOK_PAGE
const active = (task: TaskSnapshot | null): boolean => task !== null && task.finishedAt === null

/** Commit notifications are hints; startup's full check remains the durable recovery path. */
export class ChapterSearchRecheckQueue {
  private readonly pending = new Set<string>()
  private readonly stop = new AbortController()
  private scanRequested = false
  private started = false
  private running: Promise<void> | null = null
  private currentTask: string | null = null

  constructor(private readonly library: Pick<LibraryRepositoryContract, 'getIndexFactSnapshot' | 'listIndexBookIds'>,
    private readonly coordinator: TaskCoordinator, private readonly imports: Pick<PostImportQueue, 'getTask'>,
    private readonly maintenance: Pick<SearchMaintenance, 'getTask' | 'enqueue'>,
    private readonly retryPendingIndex?: (bookId: string) => Promise<void>) {}

  notify(bookId: string): void {
    if (this.stop.signal.aborted || !IMPORT_DIRECTORY_ID.test(bookId)) return
    if (this.pending.has(bookId)) return
    if (this.pending.size < MAX_PENDING_CHAPTER_RECHECKS) this.pending.add(bookId)
    else this.scanRequested = true
    this.kick()
  }

  start(): void { this.started = true; this.kick() }
  requestScan(): void {
    if (this.stop.signal.aborted) return
    this.scanRequested = true; this.kick()
  }
  whenIdle(): Promise<void> { return this.running ?? Promise.resolve() }

  private kick(): void {
    if (!this.started || this.stop.signal.aborted || this.running || (!this.pending.size && !this.scanRequested)) return
    this.running = Promise.resolve().then(() => this.drain()).finally(() => {
      this.running = null
      this.kick()
    })
  }

  private async drain(): Promise<void> {
    while (!this.stop.signal.aborted) {
      const id = this.pending.values().next().value as string | undefined
      if (id !== undefined) {
        // Remove before awaiting: another commit during this check must cause a later check.
        this.pending.delete(id)
        await this.recheck(id)
      } else if (this.scanRequested) {
        this.scanRequested = false
        await this.scan()
      } else return
    }
  }

  private async scan(): Promise<void> {
    let after: string | null = null
    try {
      for (;;) {
        if (this.stop.signal.aborted) return
        const ids = await this.library.listIndexBookIds(after, MAX_INDEX_BOOK_PAGE)
        if (this.stop.signal.aborted) return
        if (!Array.isArray(ids) || ids.length > MAX_INDEX_BOOK_PAGE) return
        let previous = after ?? ''
        for (const id of ids) {
          if (typeof id !== 'string' || !IMPORT_DIRECTORY_ID.test(id) || id <= previous) return
          previous = id
        }
        if (!ids.length) return
        for (const id of ids) {
          if (this.stop.signal.aborted) return
          this.pending.delete(id)
          await this.recheck(id)
        }
        after = ids.at(-1)!
      }
    } catch { /* A later commit or next startup can retry a failed facts scan. */ }
  }

  private blocked(job: PostImportJob): boolean {
    return active(this.imports.getTask(job, 'index')) || active(this.maintenance.getTask(job, 'index'))
  }

  private capacityAvailable(): boolean {
    const tasks = this.coordinator.list()
    return tasks.length < MAX_RETAINED_TASK_SNAPSHOTS || tasks.some((task) => task.finishedAt !== null)
  }

  /** At most one subscription, including synchronous replay and cancellation cleanup. */
  private waitUntil(ready: () => boolean): Promise<void> {
    return new Promise<void>((resolve) => {
      let settled = false, unsubscribe = () => undefined as void
      const finish = () => {
        if (settled) return
        settled = true; unsubscribe(); this.stop.signal.removeEventListener('abort', finish); resolve()
      }
      this.stop.signal.addEventListener('abort', finish, { once: true })
      if (this.stop.signal.aborted) finish()
      if (!settled) unsubscribe = this.coordinator.subscribe(() => { if (ready()) finish() })
      if (settled) unsubscribe()
    })
  }

  private async recheck(bookId: string): Promise<void> {
    let retriedPending = false
    try {
      for (;;) {
        if (this.stop.signal.aborted) return
        const facts = this.library.getIndexFactSnapshot(bookId)
        if (facts.deletedAt) return
        const job = { bookId, contentHash: facts.contentHash }
        // A previous task may have captured facts before the commit. Its success is not our check.
        if (this.blocked(job)) {
          await this.waitUntil(() => !this.blocked(job))
          continue
        }
        if (!retriedPending && this.retryPendingIndex) {
          if (!this.capacityAvailable()) {
            await this.waitUntil(() => this.capacityAvailable())
            continue
          }
          retriedPending = true
          try { await this.retryPendingIndex(bookId) } catch { /* Still attempt the rebuildable cache check. */ }
          continue
        }
        let task: TaskSnapshot
        const beforeEnqueue = this.coordinator.list()
        try { task = this.maintenance.enqueue(bookId, 'check') } catch (error) {
          if (!(error instanceof TaskCoordinatorCapacityError)) throw error
          // Capacity also means a previous maintenance task owns this book, possibly
          // under an older content hash that blocked(job) cannot find. Immediate
          // subscription replay must not spin while that task awaits its worker.
          // Capture before enqueue so a synchronous task change cannot be missed.
          const before = JSON.stringify(beforeEnqueue)
          await this.waitUntil(() => JSON.stringify(this.coordinator.list()) !== before)
          continue
        }
        this.currentTask = task.id
        await this.waitUntil(() => !active(this.coordinator.get(task.id)))
        this.currentTask = null
        return
      }
    } catch {
      // Consume this hint on failure. Never retry forever merely because another task reports progress.
      // A subsequent commit, explicit rebuild or startup scan provides the next retry boundary.
    }
  }

  dispose(): void {
    if (this.stop.signal.aborted) return
    this.stop.abort(); this.pending.clear(); this.scanRequested = false
    if (this.currentTask) this.coordinator.cancel(this.currentTask)
  }
}
