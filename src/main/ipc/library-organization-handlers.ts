import type { IpcMainInvokeEvent } from 'electron'
import { V1_IPC_CHANNELS, type DeleteTagRequest, type IpcErrorCode, type IpcResult, type OrganizeRequest,
  type PageRequest, type RestoreBookRequest, type SaveTagRequest } from '../../shared/ipc'
import { validateV1IpcRequest, validateV1IpcResponse } from '../../shared/validation'
import { TagConflict } from '../db/tags-repository'
import { AppError } from '../services/errors'
import type { LibraryOrganizationRepositoryContract } from '../services/repository-contracts'
import { assertTrustedSender } from './trusted-sender'

const { library } = V1_IPC_CHANNELS
const messages = {
  INVALID_REQUEST: '书架组织请求无效，所选标签可能已变更。',
  NOT_FOUND: '这本书已不在书架中。',
  CONFLICT: '同名标签已存在。',
  UNSUPPORTED_FORMAT: '当前书库暂不支持书架分类和标签。',
  CANCELLED: '书架请求已取消。',
  PERMISSION_DENIED: '不允许此书架请求。',
  STORAGE_FAILED: '无法访问书架分类和标签，请稍后重试。',
  INTERNAL_ERROR: '暂时无法处理书架请求。',
} satisfies Partial<Record<IpcErrorCode, string>>
type OrganizationError = keyof typeof messages
type OrganizationChannel = typeof library[keyof LibraryOrganizationRepositoryContract]
const restoreMessages: Partial<Record<OrganizationError, string>> = {
  INVALID_REQUEST: '恢复请求无效或已过期，请刷新回收站后重试。',
  NOT_FOUND: '这本书已不在回收站中。',
  CONFLICT: '书架中已有内容相同的书籍，无法恢复。',
  UNSUPPORTED_FORMAT: '当前书库暂不支持从回收站恢复书籍。',
  STORAGE_FAILED: '无法恢复这本书，请稍后重试。',
}

function failure(channel: OrganizationChannel, code: OrganizationError): IpcResult<never> {
  const message = (channel === library.restoreBook ? restoreMessages[code] : undefined) ?? messages[code]
  return { ok: false, error: { code, message } }
}

function errorCode(channel: OrganizationChannel, error: unknown): OrganizationError {
  if (error instanceof TagConflict) return 'CONFLICT'
  if (error instanceof AppError) {
    switch (error.code) {
      case 'DUPLICATE_BOOK': return channel === library.restoreBook ? 'CONFLICT' : 'INTERNAL_ERROR'
      case 'BOOK_NOT_FOUND': return 'NOT_FOUND'
      case 'INVALID_REQUEST':
      case 'STORAGE_FAILED': return error.code
    }
  }
  return 'INTERNAL_ERROR'
}

export function libraryOrganizationHandlers(repository: LibraryOrganizationRepositoryContract | undefined, isDisposed: () => boolean,
  committed?: (bookId: string) => void, restored?: (bookId: string) => void) {
  const handle = <Request>(channel: OrganizationChannel, run: (repository: LibraryOrganizationRepositoryContract, request: Request) => unknown) =>
    async (event: IpcMainInvokeEvent, request: unknown): Promise<IpcResult<unknown>> => {
      try { assertTrustedSender(event) } catch { return failure(channel, 'PERMISSION_DENIED') }
      if (isDisposed()) return failure(channel, 'CANCELLED')
      try {
        if (!validateV1IpcRequest(channel, request)) return failure(channel, 'INVALID_REQUEST')
      } catch { return failure(channel, 'INVALID_REQUEST') }
      if (!repository) return failure(channel, 'UNSUPPORTED_FORMAT')

      try {
        const result = { ok: true, value: run(repository, request as Request) } as const
        return validateV1IpcResponse(channel, result, request) ? result : failure(channel, 'INTERNAL_ERROR')
      } catch (error) { return failure(channel, errorCode(channel, error)) }
    }

  return {
    shelfPage: handle(library.shelfPage, (repo, request: PageRequest) => repo.shelfPage(request)),
    trashPage: handle(library.trashPage, (repo, request: PageRequest) => repo.trashPage(request)),
    restoreBook: handle(library.restoreBook, (repo, request: RestoreBookRequest) => {
      const receipt = repo.restoreBook(request, committed)
      restored?.(receipt.bookId)
      return receipt
    }),
    tagPage: handle(library.tagPage, (repo, request: PageRequest) => repo.tagPage(request)),
    organize: handle(library.organize, (repo, request: OrganizeRequest) => repo.organize(request, committed)),
    saveTag: handle(library.saveTag, (repo, request: SaveTagRequest) => repo.saveTag(request, committed)),
    deleteTag: handle(library.deleteTag, (repo, request: DeleteTagRequest) => repo.deleteTag(request, committed)),
  }
}
