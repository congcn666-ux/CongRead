import type { IpcMainInvokeEvent } from 'electron'
import { V1_IPC_CHANNELS, type AnnotationCreateRequest, type AnnotationCreateResponse, type IpcErrorCode } from '../../shared/ipc'
import { validateV1IpcRequest, validateV1IpcResponse } from '../../shared/validation'
import { BookmarkConflict } from '../services/bookmark-excerpt'
import { AppError } from '../services/errors'
import type { RepositoryContext } from '../services/repository-contracts'
import { assertTrustedSender } from './trusted-sender'

const channel = V1_IPC_CHANNELS.annotations.create
const messages = {
  INVALID_REQUEST: '书签请求无效。',
  UNSUPPORTED_FORMAT: '当前书库或文档格式暂不支持创建书签。',
  NOT_FOUND: '这本书已不在书架中。',
  CONFLICT: '书签位置已存在或正文已变更，请重新加载。',
  PERMISSION_DENIED: '不允许此书签请求。',
  CANCELLED: '书签请求已取消。',
  STORAGE_FAILED: '无法保存书签，请稍后重试。',
  INTERNAL_ERROR: '暂时无法创建书签。',
} satisfies Partial<Record<IpcErrorCode, string>>
const failure = (code: keyof typeof messages): AnnotationCreateResponse => ({ ok: false, error: { code, message: messages[code] } })
class SenderRevoked extends AppError {
  constructor() { super('CANCELLED', '请求权限已撤销。') }
}

export function annotationCreateHandler(userData: string, annotations: RepositoryContext['annotations'], isDisposed: () => boolean) {
  return async (event: IpcMainInvokeEvent, request: unknown): Promise<AnnotationCreateResponse> => {
    const assertActive = () => {
      try { assertTrustedSender(event) } catch { throw new SenderRevoked() }
      if (isDisposed()) throw new AppError('CANCELLED', '书签请求已取消。')
    }
    try {
      assertActive()
      if (!validateV1IpcRequest(channel, request)) return failure('INVALID_REQUEST')
      if (!annotations) return failure('UNSUPPORTED_FORMAT')
      const value = await annotations.create(userData, request as AnnotationCreateRequest, assertActive)
      // The reply carries actual book text. Recheck before disclosing it across IPC.
      assertActive()
      const result = { ok: true as const, value }
      return validateV1IpcResponse(channel, result, request) ? result : failure('INTERNAL_ERROR')
    } catch (error) {
      if (error instanceof SenderRevoked) return failure('PERMISSION_DENIED')
      if (error instanceof BookmarkConflict) return failure('CONFLICT')
      if (error instanceof AppError) {
        if (error.code === 'BOOK_NOT_FOUND') return failure('NOT_FOUND')
        if (error.code === 'UNSUPPORTED_FILE') return failure('UNSUPPORTED_FORMAT')
        if (error.code === 'CANCELLED' || error.code === 'STORAGE_FAILED' || error.code === 'INVALID_REQUEST') return failure(error.code)
      }
      return failure('INTERNAL_ERROR')
    }
  }
}
