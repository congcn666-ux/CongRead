import type { IpcMainInvokeEvent } from 'electron'
import type { BookMetadata } from '../../shared/domain'
import type { BookMetadataResponse } from '../../shared/ipc'
import { isBookMetadataRequest } from '../../shared/validation'
import { AppError } from '../services/errors'
import type { RepositoryContext } from '../services/repository-contracts'
import { assertTrustedSender } from './trusted-sender'

export function cleanMetadata(metadata: BookMetadata): BookMetadata {
  return {
    title: metadata.title.trim(),
    author: metadata.author?.trim() || null,
    description: metadata.description?.replace(/\r\n/g, '\n').trim() || null,
  }
}

export function metadataHandler(books: RepositoryContext['books'], disposed: () => boolean, committed?: (id: string) => void) {
  return async (event: IpcMainInvokeEvent, input: unknown): Promise<BookMetadataResponse> => {
    try { assertTrustedSender(event) } catch {
      return { ok: false, error: { code: 'PERMISSION_DENIED', message: '不允许访问书籍信息。' } }
    }
    if (disposed()) return { ok: false, error: { code: 'CANCELLED', message: '书库已关闭。' } }
    if (!isBookMetadataRequest(input)) {
      return { ok: false, error: { code: 'INVALID_REQUEST', message: '请检查书名、作者和简介的长度及字符。' } }
    }
    if (!books) return { ok: false, error: { code: 'UNSUPPORTED_FORMAT', message: '当前书库不支持编辑书籍信息。' } }
    const request = input
    const { bookId } = request
    try {
      if (request.action === 'read') return { ok: true, value: books.metadata(bookId) }
      const value = books.setMetadata(bookId, request.action === 'save' ? cleanMetadata(request.metadata) : null)
      committed?.(bookId)
      return { ok: true, value }
    } catch (error) {
      if (error instanceof AppError && error.code === 'BOOK_NOT_FOUND') {
        return { ok: false, error: { code: 'NOT_FOUND', message: '这本书已不在书架中。' } }
      }
      return { ok: false, error: { code: 'STORAGE_FAILED', message: '无法访问书籍信息，请重试。' } }
    }
  }
}
