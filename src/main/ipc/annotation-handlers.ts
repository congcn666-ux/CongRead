import type { IpcMainInvokeEvent } from 'electron'
import {
  V1_IPC_CHANNELS, type AnnotationCreateRequest, type AnnotationDeleteRequest,
  type AnnotationsListRequest, type AnnotationUpdateRequest, type IpcErrorCode, type IpcResult,
} from '../../shared/ipc'
import { validateV1IpcRequest, validateV1IpcResponse } from '../../shared/validation'
import { BookmarkConflict } from '../services/bookmark-excerpt'
import { AppError } from '../services/errors'
import type { EpubAnnotationSource, PdfAnnotationSource } from '../db/annotations-repository'
import type { RepositoryContext } from '../services/repository-contracts'
import { assertTrustedSender } from './trusted-sender'

const channels = V1_IPC_CHANNELS.annotations
const bookmarkMessages = {
  INVALID_REQUEST: '书签请求无效。',
  UNSUPPORTED_FORMAT: '当前书库或文档格式暂不支持创建书签。',
  NOT_FOUND: '这本书已不在书架中。',
  CONFLICT: '书签位置已存在或正文已变更，请重新加载。',
  PERMISSION_DENIED: '不允许此书签请求。',
  CANCELLED: '书签请求已取消。',
  STORAGE_FAILED: '无法保存书签，请稍后重试。',
  INTERNAL_ERROR: '暂时无法创建书签。',
} satisfies Partial<Record<IpcErrorCode, string>>
const markMessages = {
  INVALID_REQUEST: '批注请求无效，请刷新后重试。',
  UNSUPPORTED_FORMAT: '当前书库或文档格式暂不支持批注。',
  NOT_FOUND: '未找到对应的书籍或批注。',
  CONFLICT: '批注或正文已变更，请重新加载。',
  PERMISSION_DENIED: '不允许此批注请求。',
  CANCELLED: '批注请求已取消。',
  STORAGE_FAILED: '无法访问批注，请稍后重试。',
  INTERNAL_ERROR: '暂时无法处理批注。',
} satisfies typeof bookmarkMessages

class SenderRevoked extends AppError {
  constructor() { super('CANCELLED', '请求权限已撤销。') }
}

type Annotations = NonNullable<RepositoryContext['annotations']>
type Channel = typeof channels['create' | 'listMarks' | 'update' | 'deleteMark']

function annotationHandler<Request, Value>(
  channel: Channel, annotations: Annotations | undefined, isDisposed: () => boolean,
  run: (repository: Annotations, request: Request, assertActive: () => void) => Value | Promise<Value>,
) {
  return async (event: IpcMainInvokeEvent, request: unknown): Promise<IpcResult<Value>> => {
    let messages = markMessages
    const failure = (code: keyof typeof messages): IpcResult<Value> => ({ ok: false, error: { code, message: messages[code] } })
    const assertActive = () => {
      try { assertTrustedSender(event) } catch { throw new SenderRevoked() }
      if (isDisposed()) throw new AppError('CANCELLED', messages.CANCELLED)
    }
    try {
      assertActive()
      try {
        if (channel === channels.create && (request as AnnotationCreateRequest | null)?.kind === 'bookmark') messages = bookmarkMessages
        if (!validateV1IpcRequest(channel, request)) return failure('INVALID_REQUEST')
      } catch { return failure('INVALID_REQUEST') }
      if (!annotations) return failure('UNSUPPORTED_FORMAT')
      let value: Value
      try {
        value = await run(annotations, request as Request, assertActive)
      } finally {
        // Both text and repository errors are private to the original caller.
        assertActive()
      }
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

export function annotationHandlers(userData: string, annotations: RepositoryContext['annotations'], isDisposed: () => boolean,
  onMarksCommitted?: (bookId: string) => void, epubStore?: EpubAnnotationSource, pdfStore?: PdfAnnotationSource) {
  function committed(bookId: string) {
    try { onMarksCommitted?.(bookId) } catch { /* Startup rechecks published caches against SQLite. */ }
  }
  return {
    create: annotationHandler(channels.create, annotations, isDisposed,
      async (repo, input: AnnotationCreateRequest, guard) => {
        const mark = await repo.create(userData, input, guard, epubStore, pdfStore)
        committed(mark.bookId)
        return mark
      }),
    listMarks: annotationHandler(channels.listMarks, annotations, isDisposed,
      (repo, input: AnnotationsListRequest) => repo.listMarks(input)),
    update: annotationHandler(channels.update, annotations, isDisposed,
      (repo, input: AnnotationUpdateRequest) => {
        const mark = repo.update(input)
        committed(mark.bookId)
        return mark
      }),
    deleteMark: annotationHandler(channels.deleteMark, annotations, isDisposed,
      (repo, input: AnnotationDeleteRequest) => {
        const deleted = repo.deleteMark(input)
        if (deleted) committed(input.bookId)
        return { deleted }
      }),
  }
}
