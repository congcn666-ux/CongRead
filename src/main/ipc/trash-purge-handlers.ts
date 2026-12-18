import type { IpcMainInvokeEvent } from 'electron'
import { V1_IPC_CHANNELS, type EmptyTrashStatusRequest, type IpcErrorCode, type IpcResult, type PurgeBookRequest } from '../../shared/ipc'
import { validateV1IpcRequest, validateV1IpcResponse } from '../../shared/validation'
import { AppError } from '../services/errors'
import type { PostImportQueue } from '../services/import/post-processing-queue'
import type { RepositoryContext } from '../services/repository-contracts'
import { TaskCoordinator } from '../services/tasks/coordinator'
import { EmptyTrashService } from '../services/trash/empty-trash-service'
import { TrashPurgeService } from '../services/trash/purge-service'
import { assertTrustedSender } from './trusted-sender'

const { purgeBook, emptyTrash, emptyTrashStatus } = V1_IPC_CHANNELS.library

type TrashChannel = typeof purgeBook | typeof emptyTrash | typeof emptyTrashStatus

const messages = {
  INVALID_REQUEST: '彻底删除请求无效或已过期，请刷新回收站后重试。',
  NOT_FOUND: '这本书已不在回收站中。',
  UNSUPPORTED_FORMAT: '当前书库暂不支持从回收站彻底删除书籍。',
  CANCELLED: '彻底删除请求已取消。',
  PERMISSION_DENIED: '不允许此彻底删除请求。',
  STORAGE_FAILED: '无法彻底删除这本书，请稍后重试。',
  INTERNAL_ERROR: '暂时无法彻底删除这本书，请稍后重试。',
} satisfies Partial<Record<IpcErrorCode, string>>

const emptyTrashMessages: Partial<Record<keyof typeof messages, string>> = {
  INVALID_REQUEST: '清空回收站请求无效，请确认后重试。',
  NOT_FOUND: '未找到对应的清空回收站任务。',
  UNSUPPORTED_FORMAT: '当前书库暂不支持清空回收站。',
  CANCELLED: '清空回收站已取消。',
  PERMISSION_DENIED: '不允许此清空回收站请求。',
  STORAGE_FAILED: '无法发起清空回收站任务，请稍后重试。',
  INTERNAL_ERROR: '暂时无法处理清空回收站请求，请稍后重试。',
}

type PurgeError = keyof typeof messages

function failure(channel: TrashChannel, code: PurgeError): IpcResult<never> {
  const message = (channel === purgeBook ? undefined : emptyTrashMessages[code]) ?? messages[code]
  return { ok: false, error: { code, message } }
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
  repositories: Pick<RepositoryContext, 'books' | 'libraryOrganization'> | undefined,
  isDisposed: () => boolean,
  runExclusive: <T>(bookId: string, action: () => Promise<T>) => Promise<T>,
  postImportQueue?: Pick<PostImportQueue, 'cancelForTrash'>,
  onTrashed?: (bookId: string) => void,
  externalCoordinator?: TaskCoordinator,
) {
  const books = repositories?.books
  const purgeService = books?.exists && books.getTrashPurgeTarget && books.purgeTrashed
    ? new TrashPurgeService(userDataPath, {
      exists: bookId => books.exists!(bookId),
      getTrashPurgeTarget: (bookId, deletedAt) => books.getTrashPurgeTarget!(bookId, deletedAt),
      purgeTrashed: (bookId, deletedAt) => books.purgeTrashed!(bookId, deletedAt),
    })
    : undefined

  let ownedCoordinator: TaskCoordinator | undefined
  let emptyTrashService: EmptyTrashService | undefined

  const purgeOne = async (bookId: string, deletedAt: string) => {
    if (!purgeService) throw new AppError('STORAGE_FAILED', '当前书库不支持彻底删除。')
    return runExclusive(bookId, async () => {
      postImportQueue?.cancelForTrash(bookId)
      onTrashed?.(bookId)
      const purged = await purgeService.purgeBook(bookId, deletedAt)
      return { bookId: purged.bookId, deletedAt: purged.deletedAt }
    })
  }

  const getEmptyTrashService = (): EmptyTrashService | undefined => {
    if (!purgeService || !repositories?.libraryOrganization) return undefined
    if (!emptyTrashService) {
      const coordinator = externalCoordinator ?? (ownedCoordinator = new TaskCoordinator())
      emptyTrashService = new EmptyTrashService({
        coordinator,
        listTrashPage: request => repositories.libraryOrganization!.trashPage(request),
        purgeBook: async (bookId, deletedAt) => { await purgeOne(bookId, deletedAt) },
      })
    }
    return emptyTrashService
  }

  return {
    purgeBook: async (event: IpcMainInvokeEvent, request: unknown): Promise<IpcResult<unknown>> => {
      try { assertTrustedSender(event) } catch { return failure(purgeBook, 'PERMISSION_DENIED') }
      if (isDisposed()) return failure(purgeBook, 'CANCELLED')
      try {
        if (!validateV1IpcRequest(purgeBook, request)) return failure(purgeBook, 'INVALID_REQUEST')
      } catch {
        return failure(purgeBook, 'INVALID_REQUEST')
      }
      if (!purgeService) return failure(purgeBook, 'UNSUPPORTED_FORMAT')

      const { bookId, deletedAt } = request as PurgeBookRequest
      try {
        const value = await purgeOne(bookId, deletedAt)
        const result = { ok: true, value } as const
        return validateV1IpcResponse(purgeBook, result, request) ? result : failure(purgeBook, 'INTERNAL_ERROR')
      } catch (error) {
        return failure(purgeBook, mapErrorCode(error))
      }
    },

    emptyTrash: async (event: IpcMainInvokeEvent, request: unknown): Promise<IpcResult<unknown>> => {
      try { assertTrustedSender(event) } catch { return failure(emptyTrash, 'PERMISSION_DENIED') }
      if (isDisposed()) return failure(emptyTrash, 'CANCELLED')
      try {
        if (!validateV1IpcRequest(emptyTrash, request)) return failure(emptyTrash, 'INVALID_REQUEST')
      } catch {
        return failure(emptyTrash, 'INVALID_REQUEST')
      }
      const service = getEmptyTrashService()
      if (!service) return failure(emptyTrash, 'UNSUPPORTED_FORMAT')

      try {
        const result = { ok: true, value: service.start() } as const
        return validateV1IpcResponse(emptyTrash, result, request) ? result : failure(emptyTrash, 'INTERNAL_ERROR')
      } catch (error) {
        return failure(emptyTrash, mapErrorCode(error))
      }
    },

    emptyTrashStatus: async (event: IpcMainInvokeEvent, request: unknown): Promise<IpcResult<unknown>> => {
      try { assertTrustedSender(event) } catch { return failure(emptyTrashStatus, 'PERMISSION_DENIED') }
      if (isDisposed()) return failure(emptyTrashStatus, 'CANCELLED')
      try {
        if (!validateV1IpcRequest(emptyTrashStatus, request)) return failure(emptyTrashStatus, 'INVALID_REQUEST')
      } catch {
        return failure(emptyTrashStatus, 'INVALID_REQUEST')
      }
      const service = getEmptyTrashService()
      if (!service) return failure(emptyTrashStatus, 'UNSUPPORTED_FORMAT')

      const { taskId } = request as EmptyTrashStatusRequest
      const status = service.getStatus(taskId)
      if (!status) return failure(emptyTrashStatus, 'NOT_FOUND')
      const result = { ok: true, value: status } as const
      return validateV1IpcResponse(emptyTrashStatus, result, request) ? result : failure(emptyTrashStatus, 'INTERNAL_ERROR')
    },

    dispose: () => {
      if (!ownedCoordinator) return
      const hasActive = ownedCoordinator.list().some(task => task.finishedAt === null)
      const shutdown = ownedCoordinator.beginShutdown()
      if (hasActive) return shutdown
    },
  }
}
