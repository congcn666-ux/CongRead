import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import { V1_IPC_CHANNELS, type IpcResult, type SearchStatusRequest } from '../../shared/ipc'
import { parseBookSearchRequest, validateV1IpcRequest, validateV1IpcResponse } from '../../shared/validation'
import { AppError } from '../services/errors'
import type { SearchService } from '../services/search/service'
import { assertTrustedSender } from './trusted-sender'

let registered = false
type SearchChannel = typeof V1_IPC_CHANNELS.search.query | typeof V1_IPC_CHANNELS.search.status
const failure = (code: 'INVALID_REQUEST' | 'NOT_FOUND' | 'CANCELLED' | 'STORAGE_FAILED' | 'INTERNAL_ERROR' | 'PERMISSION_DENIED'): IpcResult<never> => ({
  ok: false, error: { code, message: {
    INVALID_REQUEST: '搜索请求无效，请重新搜索。', NOT_FOUND: '书籍不存在。', CANCELLED: '搜索已取消。',
    STORAGE_FAILED: '搜索暂不可用，请稍后重试。', INTERNAL_ERROR: '搜索暂不可用。', PERMISSION_DENIED: '不允许此搜索请求。',
  }[code] },
})

export function registerSearchIpc(service: Pick<SearchService, 'query' | 'getStatus'>): () => void {
  if (registered) throw new Error('Search IPC already registered')
  registered = true
  let disposed = false
  const channels: SearchChannel[] = []
  const handler = (channel: SearchChannel) => async (event: IpcMainInvokeEvent, input: unknown): Promise<IpcResult<unknown>> => {
    try { assertTrustedSender(event) } catch { return failure('PERMISSION_DENIED') }
    if (disposed) return failure('CANCELLED')
    let request: unknown
    try {
      if (!validateV1IpcRequest(channel, input)) return failure('INVALID_REQUEST')
      if (channel === V1_IPC_CHANNELS.search.query) {
        const { sort: _sort, ...normalized } = parseBookSearchRequest(input)
        request = normalized
      } else { request = { schemaVersion: 1, bookId: (input as SearchStatusRequest).bookId } }
    } catch { return failure('INVALID_REQUEST') }
    try {
      const value = channel === V1_IPC_CHANNELS.search.query ? await service.query(request)
        : await service.getStatus((request as SearchStatusRequest).bookId)
      // A window can navigate/revoke trust while a worker is running.
      try { assertTrustedSender(event) } catch { return failure('PERMISSION_DENIED') }
      if (disposed) return failure('CANCELLED')
      const response = { ok: true as const, value }
      return validateV1IpcResponse(channel, response, request) ? response : failure('INTERNAL_ERROR')
    } catch (error) {
      if (error instanceof AppError) {
        switch (error.code) {
          case 'INVALID_REQUEST': return failure('INVALID_REQUEST')
          case 'BOOK_NOT_FOUND': return failure('NOT_FOUND')
          case 'CANCELLED': return failure('CANCELLED')
          case 'STORAGE_FAILED': return failure('STORAGE_FAILED')
        }
      }
      return failure('INTERNAL_ERROR')
    }
  }
  try {
    for (const channel of [V1_IPC_CHANNELS.search.query, V1_IPC_CHANNELS.search.status] as const) {
      ipcMain.handle(channel, handler(channel)); channels.push(channel)
    }
  } catch (error) {
    for (const channel of channels) ipcMain.removeHandler(channel)
    registered = false
    throw error
  }
  return () => {
    if (disposed) return
    disposed = true
    for (const channel of channels) ipcMain.removeHandler(channel)
    registered = false
  }
}
