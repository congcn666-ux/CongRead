import { randomUUID } from 'node:crypto'
import type { Stats } from 'node:fs'
import { lstat, open, rename, unlink } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { Book } from '../../../shared/models'
import type { LibraryRepositoryContract } from '../repository-contracts'
import { MAX_RETAINED_TASK_SNAPSHOTS, TaskCoordinator, TaskCoordinatorCapacityError, type TaskExecutionContext } from '../tasks/coordinator'
import type { TaskSnapshot } from '../../../shared/domain'
import { readImportControl } from './control'
import { ImportError } from './errors'
import { AppError } from '../errors'
import { parsePostImportWork, POST_IMPORT_FILE, readPostImportWork, type PostImportType } from './post-processing'
import { inspectImportPath, normalizeImportPath } from './source'
import { IMPORT_DIRECTORY_ID, IMPORT_INTENT_FILE, IMPORT_OWNER_FILE } from './workspace'
import { MAX_INDEX_BOOK_PAGE } from '../search/index-facts'

export interface PostImportJob { readonly bookId: string; readonly contentHash: string }
export type PostImportProcessor = (job: PostImportJob, context: TaskExecutionContext) => Promise<void>
function same(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size &&
    left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs
}
async function settledDirectory(directory: string): Promise<boolean> {
  await inspectImportPath(directory, 'directory')
  for (const name of [IMPORT_OWNER_FILE, IMPORT_INTENT_FILE]) {
    try { await lstat(path.join(directory, name)); return false } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error
    }
  }
  return true
}

/** Durable outbox -> bounded coordinator. No processor means pending, never placeholder success. */
export class PostImportQueue {
  private readonly processors = new Map<PostImportType, PostImportProcessor>()
  private readonly claims = new Map<string, string>()
  private readonly latestTasks = new Map<string, string>()
  private acknowledgements: Promise<unknown> = Promise.resolve()
  private resuming: Promise<void> | null = null
  private rescanRequested = false
  private readonly stop = new AbortController()
  private readonly booksRoot: string

  constructor(userDataPath: string, private readonly library: Pick<LibraryRepositoryContract, 'get' | 'getForImportRecovery' | 'getIndexFactSnapshot' | 'list' | 'listIndexBookIds' | 'importBackend'>,
    private readonly coordinator: TaskCoordinator) {
    this.booksRoot = path.join(normalizeImportPath(userDataPath), 'books')
  }

  register(type: PostImportType, processor: PostImportProcessor): void {
    if (this.stop.signal.aborted || (type !== 'analyze' && type !== 'index') || typeof processor !== 'function' || this.processors.has(type)) {
      throw new ImportError('INVALID_REQUEST')
    }
    this.processors.set(type, processor)
  }

  /** Read-only association; terminal failures remain visible without retaining unbounded history. */
  getTask(job: PostImportJob, type: PostImportType): TaskSnapshot | null {
    const id = this.latestTasks.get(`${job.bookId}:${job.contentHash}:${type}`)
    return id ? this.coordinator.get(id) : null
  }

  resume(): Promise<void> {
    if (this.stop.signal.aborted || this.processors.size === 0) return Promise.resolve()
    this.rescanRequested = true
    if (this.resuming) return this.resuming
    const scan = Promise.resolve().then(async () => {
      while (this.rescanRequested && !this.stop.signal.aborted) {
        this.rescanRequested = false
        await this.scanPending()
      }
    })
    this.resuming = scan.finally(() => {
      this.resuming = null
      if (this.rescanRequested) void this.resume().catch(() => undefined)
    })
    return this.resuming
  }

  private async scanPending(): Promise<void> {
    // Rebuildable background work must not bypass the legacy UI's storage error path.
    // Import recovery is a separate, strict startup barrier; no pending work is acknowledged here.
    if (this.library.importBackend === 'legacy-json') {
      let books: Book[]
      try { books = await this.library.list() } catch { return }
      for (const book of books) {
        if (this.stop.signal.aborted) return
        await this.dispatchInternal(book, true).catch(() => undefined)
      }
      return
    }
    let afterId: string | null = null
    for (;;) {
      if (this.stop.signal.aborted) return
      let ids: readonly string[]
      try {
        ids = await this.library.listIndexBookIds(afterId, MAX_INDEX_BOOK_PAGE)
        if (!Array.isArray(ids) || ids.length > MAX_INDEX_BOOK_PAGE) return
        let previous = afterId ?? ''
        for (const id of ids) {
          if (typeof id !== 'string' || !IMPORT_DIRECTORY_ID.test(id) || id <= previous) return
          previous = id
        }
      } catch { return }
      if (!ids.length) return
      for (const id of ids) {
        if (this.stop.signal.aborted) return
        // Soft-deleted and individually damaged books do not block later pages.
        try { await this.dispatchInternal(await this.library.get(id), true) } catch { /* Preserve that book's pending work. */ }
      }
      afterId = ids.at(-1)!
    }
  }

  async dispatch(book: Book): Promise<readonly string[]> {
    return this.dispatchInternal(book, false)
  }

  cancelForTrash(bookId: string): void {
    for (const [key, id] of this.claims) {
      if (!key.startsWith(bookId + ':')) continue
      this.coordinator.cancel(id)
      if (this.coordinator.get(id)?.finishedAt !== null) this.claims.delete(key)
    }
  }

  /** Index retries belong to the search recheck queue. Wait for the old analysis to release its claim. */
  async resumeAnalysis(bookId: string): Promise<void> {
    const book = await this.library.get(bookId)
    const job = { bookId, contentHash: book.contentHash }
    const previous = this.getTask(job, 'analyze')
    if (previous?.finishedAt === null) {
      await this.waitUntil(() => this.coordinator.get(previous.id)?.finishedAt !== null)
    }
    await this.dispatchInternal(book, true, 'analyze')
  }

  /** Chapter refresh retries only the durable index item, never a failed analysis. */
  async dispatchIndex(book: Book): Promise<readonly string[]> {
    return this.dispatchInternal(book, true, 'index')
  }

  private canEnqueue(): boolean {
    const snapshots = this.coordinator.list()
    return snapshots.length < MAX_RETAINED_TASK_SNAPSHOTS || snapshots.some((task) => task.finishedAt !== null)
  }

  private waitUntil(ready: () => boolean): Promise<void> {
    return new Promise<void>((resolve) => {
      let settled = false, unsubscribe = () => undefined as void
      const finish = () => {
        if (settled) return
        settled = true; unsubscribe(); this.stop.signal.removeEventListener('abort', finish); resolve()
      }
      const check = () => {
        if (ready()) finish()
      }
      this.stop.signal.addEventListener('abort', finish, { once: true })
      if (this.stop.signal.aborted) finish()
      if (settled) return
      unsubscribe = this.coordinator.subscribe(check)
      if (settled) unsubscribe()
    })
  }

  private async dispatchInternal(book: Book, awaitCapacity: boolean, onlyType?: PostImportType): Promise<readonly string[]> {
    if (this.stop.signal.aborted || this.processors.size === 0) return Object.freeze([])
    const work = await readPostImportWork(path.dirname(this.booksRoot), book)
    if (!work || !await settledDirectory(path.join(this.booksRoot, book.id))) return Object.freeze([])
    const scheduled: string[] = []
    for (const type of work.pending) {
      if (onlyType !== undefined && type !== onlyType) continue
      if (this.stop.signal.aborted) break
      const processor = this.processors.get(type), key = `${book.id}:${book.contentHash}:${type}`
      if (!processor) continue
      const previousId = this.claims.get(key), previous = previousId ? this.coordinator.get(previousId) : null
      if (previous && (previous.state === 'queued' || previous.state === 'running' || previous.state === 'cancelling')) continue
      for (;;) {
        if (this.stop.signal.aborted) break
        if (this.library.importBackend === 'sqlite' && this.library.getIndexFactSnapshot(book.id).deletedAt) break
        const id = randomUUID(), job = Object.freeze({ bookId: book.id, contentHash: book.contentHash })
        this.claims.set(key, id)
        try {
          this.coordinator.enqueue({ id, type, ...(type === 'analyze' ? { analysisBook: job } : {}), execute: async (context) => {
            try {
              const current = await this.library.get(job.bookId)
              if (current.contentHash !== job.contentHash || context.signal.aborted) throw new ImportError('CANCELLED')
              await processor(job, context)
              if (!context.enterFinalize() && this.coordinator.get(id)?.phase !== 'finalizing') throw new ImportError('CANCELLED')
              await this.acknowledge(current, type)
            } catch (error) {
              if (error instanceof AppError && error.code === 'CANCELLED') this.coordinator.cancel(id)
              throw error
            } finally { if (this.claims.get(key) === id) this.claims.delete(key) }
          } })
          this.latestTasks.delete(key); this.latestTasks.set(key, id)
          while (this.latestTasks.size > MAX_RETAINED_TASK_SNAPSHOTS) this.latestTasks.delete(this.latestTasks.keys().next().value!)
          scheduled.push(id)
          break
        } catch (error) {
          if (this.claims.get(key) === id) this.claims.delete(key)
          // Direct dispatch never waits. Startup recovery waits only for actual capacity,
          // and shutdown leaves the durable manifest untouched.
          if (!(error instanceof TaskCoordinatorCapacityError)) break
          if (!awaitCapacity) {
            // An import that arrives after startup's scan must not wait until the next launch.
            void this.resume().catch(() => undefined)
            break
          }
          await this.waitUntil(() => this.canEnqueue())
        }
      }
    }
    return Object.freeze(scheduled)
  }

  /** Stop background scans before storage closes; coordinator owns task cancellation. */
  dispose(): void {
    if (!this.stop.signal.aborted) this.stop.abort()
  }

  private acknowledge(book: Book, type: PostImportType): Promise<void> {
    const operation = this.acknowledgements.then(() => this.writeAcknowledgement(book, type)).catch(async (error: NodeJS.ErrnoException) => {
      // Windows can reject replacing a manifest while a concurrent reader still has it open.
      if (process.platform !== 'win32' || error?.code !== 'EPERM' || error.syscall !== 'rename') throw error
      await delay(25)
      await this.writeAcknowledgement(book, type)
    })
    this.acknowledgements = operation.catch(() => undefined)
    return operation
  }

  private async writeAcknowledgement(book: Book, type: PostImportType): Promise<void> {
    const latest = await this.library.getForImportRecovery(book.id)
    if (latest.contentHash !== book.contentHash) throw new ImportError('INVALID_CONTENT')
    const directory = path.join(this.booksRoot, book.id)
    if (!await settledDirectory(directory)) throw new ImportError('STORAGE_FAILED')
    const root = await inspectImportPath(this.booksRoot, 'directory'), folder = await inspectImportPath(directory, 'directory')
    const filename = path.join(directory, POST_IMPORT_FILE), control = await readImportControl(filename, 1024)
    if (!control) throw new ImportError('STORAGE_FAILED')
    const work = parsePostImportWork(control.value, latest)
    if (!work.pending.includes(type)) return
    const temporary = `${filename}.${randomUUID()}.tmp`
    let owned: Stats | undefined, written: Stats | undefined
    try {
      const handle = await open(temporary, 'wx', 0o600)
      try {
        owned = await handle.stat()
        await handle.writeFile(JSON.stringify({ ...work, pending: work.pending.filter((value) => value !== type) }), 'utf8')
        await handle.sync()
        written = await handle.stat()
      } finally { await handle.close() }
      const currentRoot = await inspectImportPath(this.booksRoot, 'directory'), currentFolder = await inspectImportPath(directory, 'directory')
      if (root.stats.dev !== currentRoot.stats.dev || root.stats.ino !== currentRoot.stats.ino ||
        folder.stats.dev !== currentFolder.stats.dev || folder.stats.ino !== currentFolder.stats.ino) throw new ImportError('PATH_NOT_ALLOWED')
      const current = await readImportControl(filename, 1024)
      if (!current || !same(current.identity, control.identity)) throw new ImportError('INVALID_CONTENT')
      const currentBook = await this.library.getForImportRecovery(book.id)
      if (currentBook.contentHash !== book.contentHash || !await settledDirectory(directory)) throw new ImportError('INVALID_CONTENT')
      const staging = await inspectImportPath(temporary, 'file')
      if (!written || !same(written, staging.stats) || staging.stats.nlink !== 1) throw new ImportError('INVALID_CONTENT')
      try { await rename(temporary, filename) } catch (error) {
        // As with import publication, an error may be reported after the atomic move took effect.
        const published = await readImportControl(filename, 1024).catch(() => null)
        if (!published || published.identity.dev !== written.dev || published.identity.ino !== written.ino ||
          JSON.stringify(parsePostImportWork(published.value, currentBook).pending) !==
            JSON.stringify(work.pending.filter((value) => value !== type))) throw error
      }
    } finally {
      if (owned) {
        // Only remove the file exclusively opened here; never traverse a replaced parent.
        try {
          const parent = await inspectImportPath(directory, 'directory'), current = await inspectImportPath(temporary, 'file')
          if (parent.stats.dev === folder.stats.dev && parent.stats.ino === folder.stats.ino &&
            current.stats.dev === owned.dev && current.stats.ino === owned.ino && current.stats.nlink === 1) await unlink(temporary)
        } catch { /* A renamed file is already gone; unverifiable data is retained. */ }
      }
    }
  }
}
