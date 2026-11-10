import type { IpcMainInvokeEvent, WebContents, WebFrameMain } from 'electron'
import type { SearchCancelRequest } from '../../shared/ipc'
import { AppError } from '../services/errors'

export const MAX_CANCELLABLE_SEARCHES = 2
export const MAX_SEARCH_QUERY_OWNERS = 32
export const MAX_RETIRED_SEARCH_CLIENTS = 64

interface Owner {
  readonly contents: WebContents
  readonly frame: WebFrameMain
  readonly clientId: string
  highestId: number
  readonly records: Map<number, SearchQueryRecord>
  readonly stopped: () => void
  readonly navigating: (details: { isMainFrame?: boolean; isSameDocument?: boolean }, url?: string,
    isInPlace?: boolean, isMainFrame?: boolean) => void
}
export interface SearchQueryRecord {
  readonly controller: AbortController
  readonly owner: Owner
  readonly requestId: number
}

/** Retain active slots until their query promises settle, including detached documents. */
export class SearchQuerySessions {
  private readonly owners = new Map<WebContents, Owner>()
  private readonly active = new Set<SearchQueryRecord>()
  private readonly retired = new WeakMap<WebContents, Set<string>>()
  private disposed = false

  private invalidate(owner: Owner): void {
    if (this.owners.get(owner.contents) === owner) this.owners.delete(owner.contents)
    let retired = this.retired.get(owner.contents)
    if (!retired) { retired = new Set(); this.retired.set(owner.contents, retired) }
    if (retired.size < MAX_RETIRED_SEARCH_CLIENTS) retired.add(owner.clientId)
    for (const record of owner.records.values()) record.controller.abort()
    try {
      owner.contents.removeListener('destroyed', owner.stopped)
      owner.contents.removeListener('render-process-gone', owner.stopped)
      owner.contents.removeListener('did-start-navigation', owner.navigating)
    } catch { /* Destroyed contents may already have detached their listeners. */ }
  }

  begin(event: IpcMainInvokeEvent, request: SearchCancelRequest): SearchQueryRecord {
    if (this.disposed) throw new AppError('CANCELLED', '搜索已取消。')
    const frame = event.senderFrame
    if (!frame) throw new AppError('INVALID_REQUEST', '搜索请求无效。')
    let owner = this.owners.get(event.sender)
    if (owner && owner.frame !== frame) { this.invalidate(owner); owner = undefined }
    if (!owner) {
      const retired = this.retired.get(event.sender)
      if (retired?.has(request.clientId)) throw new AppError('INVALID_REQUEST', '搜索请求无效。')
      if (retired && retired.size >= MAX_RETIRED_SEARCH_CLIENTS) throw new AppError('STORAGE_FAILED', '搜索暂不可用。')
      if (this.owners.size >= MAX_SEARCH_QUERY_OWNERS) throw new AppError('STORAGE_FAILED', '搜索暂不可用。')
      const created: Owner = { contents: event.sender, frame, clientId: request.clientId, highestId: 0, records: new Map(),
        stopped: () => this.invalidate(created),
        navigating: (details, _url, isInPlace, isMainFrame) => {
          if (details.isMainFrame === false || isMainFrame === false || details.isSameDocument === true || isInPlace === true) return
          this.invalidate(created)
        },
      }
      try {
        event.sender.on('destroyed', created.stopped)
        event.sender.on('render-process-gone', created.stopped)
        event.sender.on('did-start-navigation', created.navigating)
        this.owners.set(event.sender, created)
      } catch (error) { this.invalidate(created); throw error }
      owner = created
    }
    if (owner.clientId !== request.clientId || request.requestId <= owner.highestId) {
      throw new AppError('INVALID_REQUEST', '搜索请求无效。')
    }
    // Consume once, before invoking any asynchronous service or capacity failure.
    owner.highestId = request.requestId
    if (this.active.size >= MAX_CANCELLABLE_SEARCHES) throw new AppError('STORAGE_FAILED', '搜索暂不可用。')
    const record: SearchQueryRecord = { owner, requestId: request.requestId, controller: new AbortController() }
    owner.records.set(request.requestId, record); this.active.add(record)
    return record
  }

  cancel(event: IpcMainInvokeEvent, request: SearchCancelRequest): boolean {
    const owner = this.owners.get(event.sender)
    if (this.disposed || !owner || owner.frame !== event.senderFrame || owner.clientId !== request.clientId) return false
    const record = owner.records.get(request.requestId)
    if (!record) return false
    record.controller.abort()
    return true
  }

  current(record: SearchQueryRecord): boolean {
    try {
      return !this.disposed && !record.controller.signal.aborted &&
        this.owners.get(record.owner.contents) === record.owner && record.owner.contents.mainFrame === record.owner.frame &&
        record.owner.records.get(record.requestId) === record
    } catch { return false }
  }

  finish(record: SearchQueryRecord): void {
    this.active.delete(record)
    if (record.owner.records.get(record.requestId) === record) record.owner.records.delete(record.requestId)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const owner of [...this.owners.values()]) this.invalidate(owner)
    for (const record of this.active) record.controller.abort()
  }
}
