import { copyTaskSnapshot, isTaskId, isTaskType, MAX_SERIALIZED_TASK_SNAPSHOT_BYTES,
  type TaskSnapshot, type TaskType } from '../../../shared/domain'
import { isSearchHash } from '../../../shared/search'
import { MAX_TASK_SNAPSHOTS_EVENT_BYTES } from '../../../shared/validation'
import { createTaskSnapshot, TaskStateTransitionError, transitionTask } from './state-machine'

// Reserve the subscription envelope and an array delimiter for every maximum-sized snapshot.
export const MAX_RETAINED_TASK_SNAPSHOTS = Math.floor(
  (MAX_TASK_SNAPSHOTS_EVENT_BYTES - 1024) / (MAX_SERIALIZED_TASK_SNAPSHOT_BYTES + 1),
)

export interface TaskProgressUpdate {
  readonly completedUnits: number
  readonly totalUnits?: number | null
  readonly message?: string | null
}

export interface TaskExecutionContext {
  readonly signal: AbortSignal
  readonly reportProgress: (update: TaskProgressUpdate) => boolean
  readonly enterCommit: () => boolean
  readonly enterFinalize: () => boolean
}

export interface TaskSubmission {
  readonly id: string
  readonly type: TaskType
  readonly totalUnits?: number | null
  readonly analysisBook?: AnalysisBook
  readonly execute: (context: TaskExecutionContext) => unknown
}

interface AnalysisBook { readonly bookId: string; readonly contentHash: string }

export type TaskSnapshotListener = (snapshots: readonly TaskSnapshot[]) => void

export interface TaskCoordinatorOptions {
  readonly capacity?: number
  readonly now?: () => string
}

export interface TaskShutdownReport {
  readonly status: 'completed'
  readonly snapshots: readonly TaskSnapshot[]
}

export interface TaskShutdownWaitOptions {
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}

export type TaskShutdownWaitReport = TaskShutdownReport | {
  readonly status: 'aborted' | 'timed-out'
}

export class TaskCoordinatorInputError extends Error {
  constructor() { super('Invalid task coordinator input'); this.name = 'TaskCoordinatorInputError' }
}

export class DuplicateTaskIdError extends Error {
  constructor() { super('Task id already exists'); this.name = 'DuplicateTaskIdError' }
}

export class TaskCoordinatorShuttingDownError extends Error {
  readonly code = 'SHUTTING_DOWN' as const
  constructor() { super('Task coordinator is shutting down'); this.name = 'TaskCoordinatorShuttingDownError' }
}

export class TaskCoordinatorCapacityError extends Error {
  readonly code = 'RESOURCE_EXHAUSTED' as const
  constructor() { super('Task coordinator capacity exhausted'); this.name = 'TaskCoordinatorCapacityError' }
}

interface TaskEntry {
  snapshot: TaskSnapshot
  readonly analysisBook: AnalysisBook | null
  readonly execute: TaskSubmission['execute']
}
interface ExecutionLifecycle {
  readonly entry: TaskEntry
  readonly abortController: AbortController
  reporterOpen: boolean
  pendingFailure: boolean
  cancellationRequested: boolean
  settled: boolean
  slotReleased: boolean
}

const FAILURE_MESSAGE = '任务执行失败'
const SHUTDOWN_POLICY: Readonly<Record<TaskType, {
  readonly queued: 'cancel-rebuildable'
  readonly computing: 'request-cancel'
  readonly critical: 'wait'
}>> = Object.freeze({
  import: { queued: 'cancel-rebuildable', computing: 'request-cancel', critical: 'wait' },
  analyze: { queued: 'cancel-rebuildable', computing: 'request-cancel', critical: 'wait' },
  index: { queued: 'cancel-rebuildable', computing: 'request-cancel', critical: 'wait' },
  thumbnail: { queued: 'cancel-rebuildable', computing: 'request-cancel', critical: 'wait' },
  reencode: { queued: 'cancel-rebuildable', computing: 'request-cancel', critical: 'wait' },
  backup: { queued: 'cancel-rebuildable', computing: 'request-cancel', critical: 'wait' },
  restore: { queued: 'cancel-rebuildable', computing: 'request-cancel', critical: 'wait' },
  purge: { queued: 'cancel-rebuildable', computing: 'request-cancel', critical: 'wait' },
})

function isCanonicalTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value
}

export class TaskCoordinator {
  readonly #capacity: number
  readonly #clock: () => string
  readonly #entries = new Map<string, TaskEntry>()
  readonly #executions = new Map<string, ExecutionLifecycle>()
  readonly #queue: string[] = []
  readonly #listeners = new Set<TaskSnapshotListener>()
  #active = 0
  #dispatchScheduled = false
  #lastTimestamp: string | null = null
  #shuttingDown = false
  #shutdownPromise: Promise<TaskShutdownReport> | null = null
  #resolveShutdown: ((report: TaskShutdownReport) => void) | null = null

  constructor(options: TaskCoordinatorOptions = {}) {
    const capacity = options.capacity ?? 1
    if (!Number.isSafeInteger(capacity) || capacity <= 0 ||
      (options.now !== undefined && typeof options.now !== 'function')) throw new TaskCoordinatorInputError()
    this.#capacity = capacity
    this.#clock = options.now ?? (() => new Date().toISOString())
  }

  enqueue(submission: TaskSubmission): TaskSnapshot {
    if (this.#shuttingDown) throw new TaskCoordinatorShuttingDownError()
    let id: unknown, type: unknown, totalUnits: unknown, execute: unknown
    let analysisBook: AnalysisBook | null = null
    try {
      if (!submission || typeof submission !== 'object' || Array.isArray(submission)) throw new TaskCoordinatorInputError()
      const candidate = submission as unknown as Record<string, unknown>
      id = candidate.id; type = candidate.type; totalUnits = candidate.totalUnits; execute = candidate.execute
      const book = candidate.analysisBook as AnalysisBook | undefined
      if (book !== undefined) {
        if (!book || typeof book !== 'object' || Array.isArray(book) ||
          ![Object.prototype, null].includes(Object.getPrototypeOf(book)) ||
          Object.keys(book).length !== 2 || !Object.hasOwn(book, 'bookId') || !Object.hasOwn(book, 'contentHash')) {
          throw new TaskCoordinatorInputError()
        }
        const { bookId, contentHash } = book
        if (type !== 'analyze' || !isTaskId(bookId) || bookId.length > 128 || bookId.trim() !== bookId || !isSearchHash(contentHash)) {
          throw new TaskCoordinatorInputError()
        }
        analysisBook = { bookId, contentHash }
      }
    } catch {
      throw new TaskCoordinatorInputError()
    }
    if (!isTaskId(id) || !isTaskType(type) || typeof execute !== 'function') throw new TaskCoordinatorInputError()
    if (this.#entries.has(id)) throw new DuplicateTaskIdError()
    let snapshot: TaskSnapshot
    try {
      snapshot = createTaskSnapshot({ id, type, createdAt: this.#time(), totalUnits: totalUnits as number | null | undefined })
    } catch {
      throw new TaskCoordinatorInputError()
    }
    this.#makeRoom()
    this.#entries.set(id, { snapshot, analysisBook, execute: execute as TaskSubmission['execute'] })
    this.#queue.push(id)
    this.#notify()
    this.#scheduleDispatch()
    return copyTaskSnapshot(snapshot)
  }

  get(id: string): TaskSnapshot | null {
    if (!isTaskId(id)) throw new TaskCoordinatorInputError()
    const entry = this.#entries.get(id)
    return entry ? copyTaskSnapshot(entry.snapshot) : null
  }

  list(): readonly TaskSnapshot[] {
    return Object.freeze([...this.#entries.values()].map(({ snapshot }) => copyTaskSnapshot(snapshot)))
  }

  /** Uses retained entries and submission order. No association is exposed in the task stream. */
  getLatestAnalysisTask(bookId: string, contentHash: string): TaskSnapshot | null {
    let latest: TaskSnapshot | null = null
    for (const entry of this.#entries.values()) {
      if (entry.analysisBook?.bookId === bookId && entry.analysisBook.contentHash === contentHash) latest = entry.snapshot
    }
    return latest === null ? null : copyTaskSnapshot(latest)
  }

  cancel(id: string): boolean {
    if (!isTaskId(id)) throw new TaskCoordinatorInputError()
    const entry = this.#entries.get(id)
    if (!entry) return false
    if (entry.snapshot.state === 'queued') {
      entry.snapshot = transitionTask(entry.snapshot, { type: 'request-cancel', at: this.#time() })
      this.#removeQueuedId(id)
      this.#notify()
      return true
    }
    const execution = this.#executions.get(id)
    if (!execution) return false
    if (entry.snapshot.state === 'cancelling') return true
    if (entry.snapshot.state !== 'running' || entry.snapshot.phase !== 'computing') return false
    entry.snapshot = transitionTask(entry.snapshot, { type: 'request-cancel', at: this.#time() })
    execution.cancellationRequested = true
    execution.reporterOpen = false
    this.#notify()
    if (!execution.abortController.signal.aborted) execution.abortController.abort()
    return true
  }

  subscribe(listener: TaskSnapshotListener): () => void {
    if (typeof listener !== 'function') throw new TaskCoordinatorInputError()
    this.#listeners.add(listener)
    this.#callListener(listener)
    let subscribed = true
    return () => {
      if (!subscribed) return
      subscribed = false
      this.#listeners.delete(listener)
    }
  }

  beginShutdown(): Promise<TaskShutdownReport> {
    if (this.#shutdownPromise !== null) return this.#shutdownPromise
    this.#shuttingDown = true
    this.#shutdownPromise = new Promise<TaskShutdownReport>((resolve) => {
      this.#resolveShutdown = resolve
    })
    for (const id of [...this.#queue]) {
      const entry = this.#entries.get(id)
      if (entry?.snapshot.state === 'queued' && SHUTDOWN_POLICY[entry.snapshot.type].queued === 'cancel-rebuildable') {
        this.cancel(id)
      }
    }
    for (const [id, execution] of [...this.#executions]) {
      const { snapshot } = execution.entry
      const policy = SHUTDOWN_POLICY[snapshot.type]
      if (snapshot.state === 'running' && snapshot.phase === 'computing' &&
        policy.computing === 'request-cancel') this.cancel(id)
    }
    this.#finishShutdownIfSettled()
    return this.#shutdownPromise
  }

  waitForShutdown(options: TaskShutdownWaitOptions = {}): Promise<TaskShutdownWaitReport> {
    const timeoutMs = options.timeoutMs
    if ((timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0)) ||
      (options.signal !== undefined && !(options.signal instanceof AbortSignal))) {
      throw new TaskCoordinatorInputError()
    }
    const shutdown = this.beginShutdown()
    if (options.signal === undefined && timeoutMs === undefined) return shutdown
    if (options.signal?.aborted) return Promise.resolve(Object.freeze({ status: 'aborted' }))
    return new Promise<TaskShutdownWaitReport>((resolve) => {
      let finished = false
      let timer: ReturnType<typeof setTimeout> | null = null
      const finish = (report: TaskShutdownWaitReport): void => {
        if (finished) return
        finished = true
        if (timer !== null) clearTimeout(timer)
        options.signal?.removeEventListener('abort', onAbort)
        resolve(report)
      }
      const onAbort = (): void => finish(Object.freeze({ status: 'aborted' }))
      options.signal?.addEventListener('abort', onAbort, { once: true })
      if (options.signal?.aborted) onAbort()
      if (!finished && timeoutMs !== undefined) {
        timer = setTimeout(() => finish(Object.freeze({ status: 'timed-out' })), timeoutMs)
      }
      void shutdown.then(finish)
    })
  }

  #time(): string {
    let value: unknown
    try { value = this.#clock() } catch {
      if (this.#lastTimestamp !== null) return this.#lastTimestamp
      throw new TaskCoordinatorInputError()
    }
    if (!isCanonicalTimestamp(value)) {
      if (this.#lastTimestamp !== null) return this.#lastTimestamp
      throw new TaskCoordinatorInputError()
    }
    if (this.#lastTimestamp !== null && Date.parse(value) < Date.parse(this.#lastTimestamp)) return this.#lastTimestamp
    this.#lastTimestamp = value
    return value
  }

  #removeQueuedId(id: string): void {
    const index = this.#queue.indexOf(id)
    if (index !== -1) this.#queue.splice(index, 1)
  }

  #makeRoom(): void {
    if (this.#entries.size < MAX_RETAINED_TASK_SNAPSHOTS) return
    let oldestId: string | null = null, oldestFinishedAt = Infinity
    for (const { snapshot } of this.#entries.values()) {
      if (snapshot.finishedAt === null) continue
      const finishedAt = Date.parse(snapshot.finishedAt)
      if (finishedAt < oldestFinishedAt) { oldestId = snapshot.id; oldestFinishedAt = finishedAt }
    }
    if (oldestId === null) throw new TaskCoordinatorCapacityError()
    this.#removeQueuedId(oldestId)
    this.#entries.delete(oldestId)
  }

  #scheduleDispatch(): void {
    if (this.#dispatchScheduled) return
    this.#dispatchScheduled = true
    queueMicrotask(() => {
      this.#dispatchScheduled = false
      this.#dispatch()
    })
  }

  #dispatch(): void {
    while (this.#active < this.#capacity) {
      const id = this.#queue.shift()
      if (id === undefined) return
      const entry = this.#entries.get(id)
      if (!entry || entry.snapshot.state !== 'queued') continue
      try {
        entry.snapshot = transitionTask(entry.snapshot, { type: 'start', at: this.#time() })
      } catch {
        this.#failBeforeExecution(entry)
        continue
      }
      const execution: ExecutionLifecycle = {
        entry, abortController: new AbortController(), reporterOpen: true, pendingFailure: false,
        cancellationRequested: false, settled: false, slotReleased: false
      }
      this.#active += 1
      this.#executions.set(id, execution)
      const context = Object.freeze({
        signal: execution.abortController.signal,
        reportProgress: (update: TaskProgressUpdate) => this.#progress(execution, update),
        enterCommit: () => this.#advancePhase(execution, 'commit'),
        enterFinalize: () => this.#advancePhase(execution, 'finalize')
      })
      this.#notify()
      queueMicrotask(() => this.#run(execution, context))
    }
  }

  #run(execution: ExecutionLifecycle, context: TaskExecutionContext): void {
    let result: unknown
    try { result = execution.entry.execute(context) } catch {
      this.#settle(execution, true)
      return
    }
    if ((typeof result !== 'object' || result === null) && typeof result !== 'function') {
      this.#settle(execution, false)
      return
    }
    let then: unknown
    try { then = (result as { then?: unknown }).then } catch {
      this.#settle(execution, true)
      return
    }
    if (typeof then !== 'function') {
      this.#settle(execution, false)
      return
    }
    try {
      Reflect.apply(then, result, [
        () => this.#settle(execution, false),
        () => this.#settle(execution, true)
      ])
    } catch {
      this.#settle(execution, true)
    }
  }

  #progress(execution: ExecutionLifecycle, update: TaskProgressUpdate): boolean {
    const { entry } = execution
    if (!execution.reporterOpen || execution.settled || entry.snapshot.state !== 'running' ||
      entry.snapshot.phase === 'finalizing') return false
    try {
      entry.snapshot = transitionTask(entry.snapshot, { type: 'update-progress', at: this.#time(),
        completedUnits: update?.completedUnits, totalUnits: update?.totalUnits, message: update?.message })
    } catch {
      execution.pendingFailure = true
      execution.reporterOpen = false
      return false
    }
    this.#notify()
    return true
  }

  #advancePhase(execution: ExecutionLifecycle, phase: 'commit' | 'finalize'): boolean {
    const { entry } = execution
    if (!execution.reporterOpen || execution.settled || execution.cancellationRequested ||
      entry.snapshot.state !== 'running') return false
    try {
      if (phase === 'finalize' && entry.snapshot.message !== null) {
        entry.snapshot = transitionTask(entry.snapshot, { type: 'update-progress', at: this.#time(),
          completedUnits: entry.snapshot.completedUnits, message: null })
      }
      entry.snapshot = transitionTask(entry.snapshot, {
        type: phase === 'commit' ? 'enter-commit' : 'enter-finalize', at: this.#time()
      })
    } catch {
      return false
    }
    this.#notify()
    return true
  }

  #settle(execution: ExecutionLifecycle, runnerFailed: boolean): void {
    if (execution.settled) return
    execution.settled = true
    execution.reporterOpen = false
    try {
      if (execution.cancellationRequested) this.#writeCancelled(execution.entry)
      else if (runnerFailed || execution.pendingFailure) this.#writeFailure(execution.entry)
      else this.#writeSuccess(execution.entry)
    } finally {
      this.#releaseSlot(execution)
    }
  }

  #writeCancelled(entry: TaskEntry): void {
    if (entry.snapshot.state !== 'cancelling') return
    entry.snapshot = transitionTask(entry.snapshot, { type: 'cancel', at: this.#time() })
  }

  #writeSuccess(entry: TaskEntry): void {
    try {
      if (entry.snapshot.totalUnits !== null && entry.snapshot.completedUnits !== entry.snapshot.totalUnits) {
        entry.snapshot = transitionTask(entry.snapshot, { type: 'update-progress', at: this.#time(),
          completedUnits: entry.snapshot.totalUnits })
      }
      entry.snapshot = transitionTask(entry.snapshot, { type: 'succeed', at: this.#time() })
    } catch {
      this.#writeFailure(entry)
    }
  }

  #writeFailure(entry: TaskEntry): void {
    if (entry.snapshot.state !== 'running') return
    try {
      if (entry.snapshot.phase !== 'finalizing') {
        entry.snapshot = transitionTask(entry.snapshot, { type: 'update-progress', at: this.#time(),
          completedUnits: entry.snapshot.completedUnits, message: FAILURE_MESSAGE })
      }
      entry.snapshot = transitionTask(entry.snapshot, { type: 'fail', at: this.#time(), errorCode: 'WORKER_FAILED' })
    } catch {
      this.#failBeforeExecution(entry)
    }
  }

  #failBeforeExecution(entry: TaskEntry): void {
    try {
      entry.snapshot = transitionTask(entry.snapshot, { type: 'fail', at: this.#time(), errorCode: 'INTERNAL_ERROR' })
    } catch {
      return
    }
    this.#notify()
  }

  #releaseSlot(execution: ExecutionLifecycle): void {
    if (execution.slotReleased) return
    execution.slotReleased = true
    if (this.#executions.get(execution.entry.snapshot.id) === execution) {
      this.#executions.delete(execution.entry.snapshot.id)
    }
    this.#active -= 1
    this.#notify()
    if (!this.#shuttingDown) this.#scheduleDispatch()
    this.#finishShutdownIfSettled()
  }

  #finishShutdownIfSettled(): void {
    if (!this.#shuttingDown || this.#active !== 0 || this.#resolveShutdown === null) return
    const resolve = this.#resolveShutdown
    this.#resolveShutdown = null
    resolve(Object.freeze({ status: 'completed', snapshots: this.list() }))
  }

  #notify(): void {
    for (const listener of [...this.#listeners]) {
      if (this.#listeners.has(listener)) this.#callListener(listener)
    }
  }

  #callListener(listener: TaskSnapshotListener): void {
    try { listener(this.list()) } catch { /* Listener failures are isolated from the coordinator. */ }
  }
}
