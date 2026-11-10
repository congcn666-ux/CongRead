import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import { V1_IPC_CHANNELS, type ChapterHideRequest, type ChapterHiddenPageRequest, type ChapterRestoreRequest, type ChapterLocateRequest, type ChapterPageRequest, type ChapterStatusRequest,
  type IpcErrorCode, type IpcResult } from '../../shared/ipc'
import { validateV1IpcRequest, validateV1IpcResponse } from '../../shared/validation'
import { ChapterNavigationError, type ChapterNavigation } from '../services/chapters/navigation'
import { AppError } from '../services/errors'
import { assertTrustedSender } from './trusted-sender'

const { chapters } = V1_IPC_CHANNELS
type ChapterChannel = typeof chapters[keyof typeof chapters]
type ErrorCode = Extract<IpcErrorCode, 'INVALID_REQUEST' | 'NOT_FOUND' | 'CONFLICT' | 'UNSUPPORTED_FORMAT' |
  'CANCELLED' | 'PERMISSION_DENIED' | 'STORAGE_FAILED' | 'INTERNAL_ERROR'>
const messages: Record<ErrorCode, string> = {
  INVALID_REQUEST: '章节目录请求无效。',
  NOT_FOUND: '这本书已不在书架中。',
  CONFLICT: '章节目录或正文版本已变更，请重新加载。',
  UNSUPPORTED_FORMAT: '这本书暂不支持章节目录。',
  CANCELLED: '章节目录请求已取消。',
  PERMISSION_DENIED: '不允许此章节目录请求。',
  STORAGE_FAILED: '暂时无法读取章节目录。',
  INTERNAL_ERROR: '暂时无法读取章节目录。',
}
const failure = (code: ErrorCode): IpcResult<never> => ({ ok: false, error: { code, message: messages[code] } })

// Keep this capability failure intact through SQLite's transaction error mapping.
class SenderRevoked extends AppError {
  constructor() { super('CANCELLED', '请求权限已撤销。') }
}

function errorCode(error: unknown): ErrorCode {
  if (error instanceof SenderRevoked) return 'PERMISSION_DENIED'
  if (error instanceof ChapterNavigationError) return error.code
  if (error instanceof AppError) {
    switch (error.code) {
      case 'BOOK_NOT_FOUND': return 'NOT_FOUND'
      case 'INVALID_REQUEST':
      case 'STORAGE_FAILED':
      case 'CANCELLED': return error.code
    }
  }
  return 'INTERNAL_ERROR'
}

let registered = false
export function registerChapterIpc(service: Pick<ChapterNavigation, 'status' | 'page' | 'locate' | 'hide' | 'hiddenStatus' | 'hiddenPage' | 'restore'>): () => void {
  if (registered) throw new Error('Chapter IPC already registered')
  registered = true
  let disposed = false
  const installed: ChapterChannel[] = []

  const handle = (channel: ChapterChannel) => async (event: IpcMainInvokeEvent, request: unknown): Promise<IpcResult<unknown>> => {
    try { assertTrustedSender(event) } catch { return failure('PERMISSION_DENIED') }
    if (disposed) return failure('CANCELLED')
    try {
      if (!validateV1IpcRequest(channel, request)) return failure('INVALID_REQUEST')
    } catch { return failure('INVALID_REQUEST') }

    const assertActive = () => {
      try { assertTrustedSender(event) } catch { throw new SenderRevoked() }
      if (disposed) throw new AppError('CANCELLED', '请求已取消。')
    }
    let result: IpcResult<unknown>
    try {
      let value: unknown
      if (channel === chapters.hide) value = await service.hide(request as ChapterHideRequest, assertActive)
      else if (channel === chapters.restore) value = await service.restore(request as ChapterRestoreRequest, assertActive)
      else if (channel === chapters.hiddenStatus) value = await service.hiddenStatus(request as ChapterStatusRequest)
      else if (channel === chapters.hiddenPage) value = await service.hiddenPage(request as ChapterHiddenPageRequest)
      else if (channel === chapters.status) value = await service.status(request as ChapterStatusRequest)
      else if (channel === chapters.page) value = await service.page(request as ChapterPageRequest)
      else {
        const { bookId, revision, contentHash, locator } = request as ChapterLocateRequest
        value = await service.locate({ schemaVersion: 1, bookId, revision, contentHash,
          locator: { schemaVersion: 1, format: 'txt', offset: locator.offset } })
      }
      result = { ok: true, value }
    } catch (error) { result = failure(errorCode(error)) }

    // A committed write returns only the original book identity and acceptance.
    // Never report it as cancelled/denied after it already changed durable facts.
    // Validate this minimal acknowledgement before bypassing the read-result gate.
    if (result.ok && (channel === chapters.hide || channel === chapters.restore) &&
      validateV1IpcResponse(channel, result, request)) return result
    try { assertTrustedSender(event) } catch { return failure('PERMISSION_DENIED') }
    if (disposed) return failure('CANCELLED')
    return validateV1IpcResponse(channel, result, request) ? result : failure('INTERNAL_ERROR')
  }

  const dispose = () => {
    if (disposed) return
    disposed = true
    for (const channel of installed) ipcMain.removeHandler(channel)
    registered = false
  }
  try {
    for (const channel of [chapters.status, chapters.page, chapters.locate, chapters.hide, chapters.hiddenStatus, chapters.hiddenPage, chapters.restore]) {
      ipcMain.handle(channel, handle(channel))
      installed.push(channel)
    }
  } catch (error) {
    dispose()
    throw error
  }
  return dispose
}
