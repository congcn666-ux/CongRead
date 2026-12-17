import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import { V1_IPC_CHANNELS, type IpcResult, type SearchStatusRequest, type SearchCancelRequest } from '../../shared/ipc'
import { isSearchIndexStatus } from '../../shared/search'
import { parseBookSearchRequest, parseCancellableSearchRequest, validateV1IpcRequest, validateV1IpcResponse } from '../../shared/validation'
import { AppError } from '../services/errors'
import type { SearchService } from '../services/search/service'
import { assertTrustedSender } from './trusted-sender'
import { SearchQuerySessions, type SearchQueryRecord } from './search-query-sessions'

let registered = false
type SearchChannel = (typeof V1_IPC_CHANNELS.search)[keyof typeof V1_IPC_CHANNELS.search]
const failure = (code: 'INVALID_REQUEST' | 'NOT_FOUND' | 'CANCELLED' | 'STORAGE_FAILED' | 'INTERNAL_ERROR' | 'PERMISSION_DENIED'): IpcResult<never> => ({
  ok: false, error: { code, message: {
    INVALID_REQUEST: '搜索请求无效，请重新搜索。', NOT_FOUND: '书籍不存在。', CANCELLED: '搜索已取消。',
    STORAGE_FAILED: '搜索暂不可用，请稍后重试。', INTERNAL_ERROR: '搜索暂不可用。', PERMISSION_DENIED: '不允许此搜索请求。',
  }[code] },
})

export function registerSearchIpc(service: Pick<SearchService, 'query' | 'getStatus'>,
  retryIndex?: (bookId: string) => void): () => void {
  if (registered) throw new Error('Search IPC already registered')
  registered = true
  let disposed = false
  const sessions = new SearchQuerySessions()
  const channels: SearchChannel[] = []
  const handler = (channel: SearchChannel) => async (event: IpcMainInvokeEvent, input: unknown): Promise<IpcResult<unknown>> => {
    try { assertTrustedSender(event) } catch { return failure('PERMISSION_DENIED') }
    if (disposed) return failure('CANCELLED')
    let request: unknown
    let record: SearchQueryRecord | undefined
    try {
      if (!validateV1IpcRequest(channel, input)) return failure('INVALID_REQUEST')
      if (channel === V1_IPC_CHANNELS.search.query) {
        const { sort: _sort, ...normalized } = parseBookSearchRequest(input)
        request = normalized
      } else if (channel === V1_IPC_CHANNELS.search.queryCancellable) {
        request = parseCancellableSearchRequest(input)
      } else if (channel === V1_IPC_CHANNELS.search.cancel) {
        const { clientId, requestId } = input as SearchCancelRequest
        request = { schemaVersion: 1, clientId, requestId }
      } else {
        const { bookId, retry } = input as SearchStatusRequest
        request = { schemaVersion: 1, bookId, ...(retry === true ? { retry } : {}) }
      }
    } catch { return failure('INVALID_REQUEST') }
    try {
      let value: unknown
      if (channel === V1_IPC_CHANNELS.search.queryCancellable) {
        const wrapped = parseCancellableSearchRequest(request)
        record = sessions.begin(event, wrapped)
        const page = await service.query(wrapped.query, { signal: record.controller.signal })
        value = { schemaVersion: 1, clientId: wrapped.clientId, requestId: wrapped.requestId, page }
      } else if (channel === V1_IPC_CHANNELS.search.cancel) {
        value = { ...(request as SearchCancelRequest), accepted: sessions.cancel(event, request as SearchCancelRequest) }
      } else {
        value = channel === V1_IPC_CHANNELS.search.query ? await service.query(request)
          : await service.getStatus((request as SearchStatusRequest).bookId)
      }
      // A window can navigate/revoke trust while a worker is running.
      try { assertTrustedSender(event) } catch { return failure('PERMISSION_DENIED') }
      if (disposed || (record && !sessions.current(record))) return failure('CANCELLED')
      const response = { ok: true as const, value }
      if (!validateV1IpcResponse(channel, response, request)) return failure('INTERNAL_ERROR')
      if (channel === V1_IPC_CHANNELS.search.status && (request as SearchStatusRequest).retry && isSearchIndexStatus(value) &&
        (value.state === 'failed' || value.state === 'stale' || value.state === 'unindexed')) {
        if (!retryIndex) return failure('STORAGE_FAILED')
        retryIndex(value.bookId)
      }
      return response
    } catch (error) {
      if (record) {
        try { assertTrustedSender(event) } catch { return failure('PERMISSION_DENIED') }
        if (!sessions.current(record)) return failure('CANCELLED')
      }
      if (error instanceof AppError) {
        switch (error.code) {
          case 'INVALID_REQUEST': return failure('INVALID_REQUEST')
          case 'BOOK_NOT_FOUND': return failure('NOT_FOUND')
          case 'CANCELLED': return failure('CANCELLED')
          case 'STORAGE_FAILED': return failure('STORAGE_FAILED')
        }
      }
      return failure('INTERNAL_ERROR')
    } finally { if (record) sessions.finish(record) }
  }
  try {
    for (const channel of Object.values(V1_IPC_CHANNELS.search)) {
      ipcMain.handle(channel, handler(channel)); channels.push(channel)
    }
  } catch (error) {
    sessions.dispose()
    for (const channel of channels) ipcMain.removeHandler(channel)
    registered = false
    throw error
  }
  return () => {
    if (disposed) return
    disposed = true
    sessions.dispose()
    for (const channel of channels) ipcMain.removeHandler(channel)
    registered = false
  }
}
