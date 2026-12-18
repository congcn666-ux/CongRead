import type { IpcMainInvokeEvent } from 'electron'
import { V1_IPC_CHANNELS, type IpcErrorCode, type IpcResult, type PurgeBookRequest } from '../../shared/ipc'
import { validateV1IpcRequest, validateV1IpcResponse } from '../../shared/validation'
import { AppError } from '../services/errors'
import type { PostImportQueue } from '../services/import/post-processing-queue'
import type { RepositoryContext } from '../services/repository-contracts'
import { TrashPurgeService } from '../services/trash/purge-service'
import { assertTrustedSender } from './trusted-sender'

const { purgeBook } = V1_IPC_CHANNELS.library

const messages = {
  INVALID_REQUEST: '彻底删除请求无效或已过期，请刷新回收站后重试。',
  NOT_FOUND: '这本书已不在回收站中。',
  UNSUPPORTED_FORMAT: '当前书库暂不支持从回收站彻底删除书籍。',
  CANCELLED: '彻底删除请求已取消。',
  PERMISSION_DENIED: '不允许此彻底删除请求。',
  STORAGE_FAILED: '无法彻底删除这本书，请稍后重试。',
  INTERNAL_ERROR: '暂时无法彻底删除这本书，请稍后重试。',
} satisfies Partial<Record<IpcErrorCode, string>>

type PurgeError = keyof typeof messages

function failure(code: PurgeError): IpcResult<never> {
  return { ok: false, error: { code, message: messages[code] } }
}

function mapErrorCode(error: unknown): PurgeError {
  if (error instanceof AppError) {
    switch (error.code) {
      case 'BOOK_NOT_FOUND': return 'NOT_FOUND'
      case 'INVALID_REQUEST':
      case 'STORAGE_FAILED':
      case 'CANCELLED':
        return error.code
    }
  }
  return 'INTERNAL_ERROR'
}

export function trashPurgeHandlers(
  userDataPath: string,
  books: RepositoryContext['books'],
  isDisposed: () => boolean,
  runExclusive: <T>(bookId: string, action: () => Promise<T>) => Promise<T>,
  postImportQueue?: Pick<PostImportQueue, 'cancelForTrash'>,
  onTrashed?: (bookId: string) => void,
) {
  const purgeService = books?.exists && books.getTrashPurgeTarget && books.purgeTrashed
    ? new TrashPurgeService(userDataPath, {
      exists: bookId => books.exists!(bookId),
      getTrashPurgeTarget: (bookId, deletedAt) => books.getTrashPurgeTarget!(bookId, deletedAt),
      purgeTrashed: (bookId, deletedAt) => books.purgeTrashed!(bookId, deletedAt),
    })
    : undefined

  return {
    purgeBook: async (event: IpcMainInvokeEvent, request: unknown): Promise<IpcResult<unknown>> => {
      try { assertTrustedSender(event) } catch { return failure('PERMISSION_DENIED') }
      if (isDisposed()) return failure('CANCELLED')
      try {
        if (!validateV1IpcRequest(purgeBook, request)) return failure('INVALID_REQUEST')
      } catch {
        return failure('INVALID_REQUEST')
      }
      if (!purgeService) return failure('UNSUPPORTED_FORMAT')

      const { bookId, deletedAt } = request as PurgeBookRequest
      try {
        const value = await runExclusive(bookId, async () => {
          postImportQueue?.cancelForTrash(bookId)
          onTrashed?.(bookId)
          const purged = await purgeService.purgeBook(bookId, deletedAt)
          return { bookId: purged.bookId, deletedAt: purged.deletedAt }
        })
        const result = { ok: true, value } as const
        return validateV1IpcResponse(purgeBook, result, request) ? result : failure('INTERNAL_ERROR')
      } catch (error) {
        return failure(mapErrorCode(error))
      }
    },
  }
}
