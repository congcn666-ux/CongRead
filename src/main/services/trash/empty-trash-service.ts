import { randomUUID } from 'node:crypto'
import type { TaskState, TrashBook } from '../../../shared/domain'
import type { EmptyTrashFailure, EmptyTrashStatus, IpcErrorCode, PageRequest, PageResponse } from '../../../shared/ipc'
import { MAX_EMPTY_TRASH_FAILURES } from '../../../shared/validation'
import { AppError } from '../errors'
import { TaskCoordinator, TaskCoordinatorCapacityError, TaskCoordinatorShuttingDownError } from '../tasks/coordinator'

const PAGE_SIZE = 100
const MAX_PAGES = 500
const MAX_RETAINED_REPORTS = 16
const TERMINAL_STATES = new Set<TaskState>(['succeeded', 'failed', 'cancelled'])

interface EmptyTrashRecord {
  readonly taskId: string
  state: TaskState
  readonly total: number
  processed: number
  succeeded: number
  failed: number
  cancelled: number
  readonly failures: EmptyTrashFailure[]
}

export interface EmptyTrashServiceDependencies {
  readonly coordinator: TaskCoordinator
  readonly listTrashPage: (request: PageRequest) => PageResponse<TrashBook>
  readonly purgeBook: (bookId: string, deletedAt: string) => Promise<void>
}

export function mapPurgeFailure(error: unknown): { code: IpcErrorCode; message: string } {
  if (error instanceof AppError) {
    switch (error.code) {
      case 'BOOK_NOT_FOUND':
        return { code: 'NOT_FOUND', message: '这本书已不在回收站中。' }
      case 'INVALID_REQUEST':
        return { code: 'INVALID_REQUEST', message: '删除时间已变更，请刷新回收站后重试。' }
      case 'CANCELLED':
        return { code: 'CANCELLED', message: '这本书当前无法删除，请稍后重试。' }
      case 'STORAGE_FAILED':
        return { code: 'STORAGE_FAILED', message: '无法彻底删除这本书的文件或记录，请稍后重试。' }
    }
  }
  return { code: 'INTERNAL_ERROR', message: '暂时无法彻底删除这本书，请稍后重试。' }
}

export class EmptyTrashService {
  private readonly reports = new Map<string, EmptyTrashRecord>()
  private activeTaskId: string | null = null

  constructor(private readonly deps: EmptyTrashServiceDependencies) {}

  private snapshot(record: EmptyTrashRecord): EmptyTrashStatus {
    const task = this.deps.coordinator.get(record.taskId)
    if (task) record.state = task.state
    return {
      taskId: record.taskId,
      state: record.state,
      total: record.total,
      processed: record.processed,
      succeeded: record.succeeded,
      failed: record.failed,
      cancelled: record.cancelled,
      failures: record.failures.map(item => ({ ...item })),
    }
  }

  private pruneOldReports(): void {
    if (this.reports.size <= MAX_RETAINED_REPORTS) return
    for (const [taskId, record] of this.reports) {
      if (this.reports.size <= MAX_RETAINED_REPORTS) break
      const state = this.deps.coordinator.get(taskId)?.state ?? record.state
      if (TERMINAL_STATES.has(state)) this.reports.delete(taskId)
    }
  }

  private collectTrashBooks(): TrashBook[] {
    const items: TrashBook[] = []
    let cursor: string | null = null
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const response = this.deps.listTrashPage({ cursor, pageSize: PAGE_SIZE })
      items.push(...response.items)
      if (!response.nextCursor) return items
      cursor = response.nextCursor
    }
    throw new AppError('STORAGE_FAILED', '回收站条目过多，无法一次性清空。')
  }

  start(): EmptyTrashStatus {
    if (this.activeTaskId) {
      const existing = this.reports.get(this.activeTaskId)
      if (existing) {
        const current = this.snapshot(existing)
        if (!TERMINAL_STATES.has(current.state)) return current
      }
      this.activeTaskId = null
    }

    const items = this.collectTrashBooks()
    const taskId = `empty-trash:${randomUUID()}`
    const record: EmptyTrashRecord = {
      taskId,
      state: 'queued',
      total: items.length,
      processed: 0,
      succeeded: 0,
      failed: 0,
      cancelled: 0,
      failures: [],
    }
    this.reports.set(taskId, record)
    this.pruneOldReports()

    try {
      const initial = this.deps.coordinator.enqueue({
        id: taskId,
        type: 'purge',
        totalUnits: items.length,
        execute: async (context) => {
          try {
            for (const book of items) {
              if (context.signal.aborted) {
                record.cancelled = record.total - record.processed
                record.state = 'cancelled'
                throw new AppError('CANCELLED', '清空回收站已取消。')
              }
              try {
                await this.deps.purgeBook(book.id, book.deletedAt)
                record.succeeded += 1
              } catch (error) {
                const failure = mapPurgeFailure(error)
                record.failed += 1
                if (record.failures.length < MAX_EMPTY_TRASH_FAILURES) {
                  record.failures.push({
                    bookId: book.id,
                    title: book.title,
                    code: failure.code,
                    message: failure.message,
                  })
                }
              }
              record.processed += 1
              context.reportProgress({
                completedUnits: record.processed,
                totalUnits: record.total,
                message: `正在清空回收站（${record.processed}/${record.total}）`,
              })
            }
            context.enterFinalize()
            record.state = 'succeeded'
          } finally {
            if (this.activeTaskId === taskId) this.activeTaskId = null
          }
        },
      })
      record.state = initial.state
      this.activeTaskId = taskId
      return this.snapshot(record)
    } catch (error) {
      this.reports.delete(taskId)
      if (error instanceof TaskCoordinatorShuttingDownError) {
        throw new AppError('CANCELLED', '应用正在关闭，清空回收站已取消。')
      }
      if (error instanceof TaskCoordinatorCapacityError) {
        throw new AppError('STORAGE_FAILED', '当前后台任务繁忙，请稍后再清空回收站。')
      }
      throw error
    }
  }

  getStatus(taskId: string): EmptyTrashStatus | null {
    const record = this.reports.get(taskId)
    return record ? this.snapshot(record) : null
  }
}
