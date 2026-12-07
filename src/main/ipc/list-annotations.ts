import type { IpcMainInvokeEvent } from 'electron'
import { V1_IPC_CHANNELS, type AnnotationsListRequest, type AnnotationsListResponse, type IpcErrorCode } from '../../shared/ipc'
import { validateV1IpcRequest, validateV1IpcResponse } from '../../shared/validation'
import { AppError } from '../services/errors'
import type { RepositoryContext } from '../services/repository-contracts'
import { assertTrustedSender } from './trusted-sender'

const channel = V1_IPC_CHANNELS.annotations.list
const messages = {
  INVALID_REQUEST: '书签分页请求无效或游标已过期，请重新从首页加载。',
  UNSUPPORTED_FORMAT: '当前书库或文档格式暂不支持读取书签。',
  NOT_FOUND: '这本书已不在书架中。',
  PERMISSION_DENIED: '不允许此书签请求。',
  CANCELLED: '书签请求已取消。',
  STORAGE_FAILED: '无法读取书签，请稍后重试。',
  INTERNAL_ERROR: '暂时无法读取书签。',
} satisfies Partial<Record<IpcErrorCode, string>>
type ListErrorCode = keyof typeof messages
const failure = (code: ListErrorCode): AnnotationsListResponse => ({ ok: false, error: { code, message: messages[code] } })

function listErrorCode(error: unknown): ListErrorCode {
  if (error instanceof AppError) {
    switch (error.code) {
      case 'BOOK_NOT_FOUND': return 'NOT_FOUND'
      case 'UNSUPPORTED_FILE': return 'UNSUPPORTED_FORMAT'
      case 'INVALID_REQUEST':
      case 'STORAGE_FAILED': return error.code
    }
  }
  return 'INTERNAL_ERROR'
}

function inactiveCode(event: IpcMainInvokeEvent, isDisposed: () => boolean): ListErrorCode | null {
  try { assertTrustedSender(event) } catch { return 'PERMISSION_DENIED' }
  return isDisposed() ? 'CANCELLED' : null
}

export function annotationsListHandler(annotations: RepositoryContext['annotations'], isDisposed: () => boolean) {
  return async (event: IpcMainInvokeEvent, request: unknown): Promise<AnnotationsListResponse> => {
    const inactive = inactiveCode(event, isDisposed)
    if (inactive) return failure(inactive)
    try {
      if (!validateV1IpcRequest(channel, request)) return failure('INVALID_REQUEST')
    } catch { return failure('INVALID_REQUEST') }
    if (!annotations) return failure('UNSUPPORTED_FORMAT')

    let result: AnnotationsListResponse
    try {
      const value = await annotations.list(request as AnnotationsListRequest)
      result = { ok: true, value }
    } catch (error) { result = failure(listErrorCode(error)) }

    // A page includes book text. Recheck the sender before returning it.
    const revoked = inactiveCode(event, isDisposed)
    if (revoked) return failure(revoked)
    try {
      return validateV1IpcResponse(channel, result, request) ? result : failure('INTERNAL_ERROR')
    } catch { return failure('INTERNAL_ERROR') }
  }
}
