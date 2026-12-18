import type { IpcMainInvokeEvent } from 'electron'
import type { EncodingSwitchResult } from '../../shared/encoding'
import { isSourceEncoding, type SourceEncoding } from '../../shared/models'
import { AppError, asResult } from '../services/errors'
import { ImportError } from '../services/import/errors'
import { IMPORT_DIRECTORY_ID } from '../services/import/workspace'
import { assertTrustedSender } from './trusted-sender'

export type RunEncodingSwitch = (
  bookId: string, encoding: SourceEncoding, signal: AbortSignal, confirmedRevision?: string,
) => Promise<EncodingSwitchResult>

function assertEncodingBookId(bookId: unknown): asserts bookId is string {
  if (typeof bookId !== 'string' || bookId.length !== 36 || !IMPORT_DIRECTORY_ID.test(bookId)) {
    throw new AppError('INVALID_REQUEST', '书籍 ID 无效。')
  }
}

function encodingError(error: unknown, signal: AbortSignal): unknown {
  if (signal.aborted && (error instanceof ImportError || error instanceof AppError) && error.code === 'CANCELLED') {
    return new AppError('CANCELLED', '编码切换已取消。')
  }
  if (error instanceof ImportError) {
    switch (error.code) {
      case 'INVALID_REQUEST': return new AppError('INVALID_REQUEST', '请选择与当前编码不同的编码。')
      case 'FILE_NOT_READABLE': return new AppError('FILE_NOT_READABLE', '无法读取原始字节，无法切换编码。')
      case 'DECODE_FAILED': return new AppError('DECODE_FAILED', '该编码无法解码正文，请尝试其他编码。')
    }
  }
  return error
}

export function createEncodingSwitchHandlers(runEncodingSwitch?: RunEncodingSwitch) {
  const active = new Map<string, { controller: AbortController; done: Promise<void> }>()
  const deleting = new Set<string>()
  let closing = false

  function assertBookIdle(bookId: string) {
    if (active.has(bookId)) throw new AppError('CANCELLED', '这本书正在切换编码。')
  }

  function assertNotDeleting(bookId: string) {
    if (deleting.has(bookId)) throw new AppError('CANCELLED', '这本书正在删除。')
  }

  return {
    switchEncoding(event: IpcMainInvokeEvent, bookId: unknown, encoding: unknown, confirmedRevision: unknown) {
      assertTrustedSender(event)
      return asResult(async () => {
        assertEncodingBookId(bookId)
        if (!isSourceEncoding(encoding)) throw new AppError('INVALID_REQUEST', '请选择支持的编码。')
        if (confirmedRevision !== undefined && (
          typeof confirmedRevision !== 'string' || confirmedRevision.length !== 64 || !/^[0-9a-f]{64}$/.test(confirmedRevision)
        )) throw new AppError('INVALID_REQUEST', '编码切换确认凭据无效。')
        if (closing) throw new AppError('CANCELLED', '编码切换已取消。')
        if (!runEncodingSwitch) throw new AppError('STORAGE_FAILED', '当前使用 JSON 回退存储，仅支持预览编码。')

        assertBookIdle(bookId)
        assertNotDeleting(bookId)
        const controller = new AbortController()
        let finish!: () => void
        const done = new Promise<void>((resolve) => { finish = resolve })
        const abort = () => controller.abort()
        active.set(bookId, { controller, done })
        try {
          event.sender.once('destroyed', abort)
          event.sender.once('render-process-gone', abort)
          return await runEncodingSwitch(bookId, encoding, controller.signal, confirmedRevision)
        } catch (error) {
          throw encodingError(error, controller.signal)
        } finally {
          try {
            event.sender.removeListener('destroyed', abort)
            event.sender.removeListener('render-process-gone', abort)
          } catch { /* Destroyed contents may have detached their listeners already. */ }
          active.delete(bookId)
          finish()
        }
      }, '无法切换编码，请稍后重试。')
    },
    cancelEncoding(event: IpcMainInvokeEvent, bookId: unknown) {
      assertTrustedSender(event)
      return asResult(async () => {
        assertEncodingBookId(bookId)
        active.get(bookId)?.controller.abort()
      })
    },
    assertBookIdle,
    async runBookDeletion<T>(bookId: string, removeBook: () => Promise<T>): Promise<T> {
      assertBookIdle(bookId)
      assertNotDeleting(bookId)
      deleting.add(bookId)
      try { return await removeBook() } finally { deleting.delete(bookId) }
    },
    close() {
      closing = true
      if (active.size === 0) return
      const pending = [...active.values()]
      for (const { controller } of pending) controller.abort()
      return Promise.all(pending.map(({ done }) => done)).then(() => undefined)
    },
  }
}
