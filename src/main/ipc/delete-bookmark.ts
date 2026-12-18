import type { IpcMainInvokeEvent } from 'electron'
import { V1_IPC_CHANNELS, type BookmarkDeleteRequest, type BookmarkDeleteResponse, type IpcErrorCode } from '../../shared/ipc'
import { validateV1IpcRequest } from '../../shared/validation'
import { AppError } from '../services/errors'
import type { RepositoryContext } from '../services/repository-contracts'
import { assertTrustedSender } from './trusted-sender'

const channel = V1_IPC_CHANNELS.annotations.deleteBookmark
const messages = {
  INVALID_REQUEST: '书签删除请求无效。',
  UNSUPPORTED_FORMAT: '当前书库暂不支持删除书签。',
  PERMISSION_DENIED: '不允许此书签请求。',
  CANCELLED: '书签请求已取消。',
  STORAGE_FAILED: '无法删除书签，请稍后重试。',
  INTERNAL_ERROR: '暂时无法删除书签。',
} satisfies Partial<Record<IpcErrorCode, string>>
const failure = (code: keyof typeof messages): BookmarkDeleteResponse => ({ ok: false, error: { code, message: messages[code] } })

export function bookmarkDeleteHandler(annotations: RepositoryContext['annotations'], isDisposed: () => boolean,
  onCommitted?: (bookId: string) => void) {
  return async (event: IpcMainInvokeEvent, request: unknown): Promise<BookmarkDeleteResponse> => {
    try { assertTrustedSender(event) } catch { return failure('PERMISSION_DENIED') }
    if (isDisposed()) return failure('CANCELLED')
    if (!validateV1IpcRequest(channel, request)) return failure('INVALID_REQUEST')
    if (!annotations) return failure('UNSUPPORTED_FORMAT')

    try {
      const target = request as BookmarkDeleteRequest
      const deleted = annotations.deleteBookmark(target)
      if (deleted) {
        try { onCommitted?.(target.bookId) } catch { /* Startup rechecks published caches against SQLite. */ }
      }
      return { ok: true, value: { deleted } }
    } catch (error) {
      return failure(error instanceof AppError && error.code === 'STORAGE_FAILED' ? error.code : 'INTERNAL_ERROR')
    }
  }
}
