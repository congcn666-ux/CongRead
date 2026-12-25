import path from 'node:path'
import { BrowserWindow, dialog, type IpcMainInvokeEvent } from 'electron'
import { V1_IPC_CHANNELS, type AnnotationExportRequest, type AnnotationExportResponse } from '../../shared/ipc'
import { validateV1IpcRequest } from '../../shared/validation'
import type { BookExport } from '../services/export/book'
import { serializeMarkdown } from '../services/export/markdown'
import { serializeText } from '../services/export/text'
import { AppError } from '../services/errors'
import type { MainLocaleResolver } from './locale'
import { assertTrustedSender } from './trusted-sender'

type WriteExport = (destination: string, text: string, check: () => void) => Promise<void>

function suggestedName(title: string, format: string, locale: 'zh-CN' | 'en') {
  const clean = title.replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ').trim()
  const prefix = locale === 'en' ? 'Reading-Notes-' : '阅读笔记-'
  return prefix + [...clean].slice(0, 60).join('') + '.' + format
}

export function exportBookHandler(read: ((bookId: string) => BookExport) | undefined, write: WriteExport,
  disposed: () => boolean, getLocale?: MainLocaleResolver) {
  let busy = false
  return async (event: IpcMainInvokeEvent, input: unknown): Promise<AnnotationExportResponse> => {
    const denied = { ok: false, error: { code: 'PERMISSION_DENIED', message: '不允许此导出请求。' } } as const
    function check() {
      if (disposed()) throw denied
      try { assertTrustedSender(event) } catch { throw denied }
    }
    try { check() } catch { return denied }
    if (!validateV1IpcRequest(V1_IPC_CHANNELS.annotations.exportBook, input)) {
      return { ok: false, error: { code: 'INVALID_REQUEST', message: '请选择有效的书籍和导出格式。' } }
    }
    if (!read) return { ok: false, error: { code: 'UNSUPPORTED_FORMAT', message: '当前书库暂不支持导出。' } }
    if (busy) return { ok: false, error: { code: 'CONFLICT', message: '已有导出操作，请稍候。' } }
    const { bookId, format } = input as AnnotationExportRequest
    busy = true
    try {
      const owner = BrowserWindow.fromWebContents(event.sender)
      if (!owner) return denied
      const book = read(bookId)
      const locale = getLocale ? await getLocale() : 'zh-CN'
      const result = await dialog.showSaveDialog(owner, {
        title: locale === 'en' ? 'Export Notes & Excerpts' : '导出笔记与摘录',
        defaultPath: suggestedName(book.title, format, locale),
        filters: [{
          name: format === 'md'
            ? (locale === 'en' ? 'Markdown Document' : 'Markdown 文档')
            : (locale === 'en' ? 'TXT Text' : 'TXT 文本'),
          extensions: [format],
        }],
        properties: ['showOverwriteConfirmation', 'dontAddToRecent'],
      })
      check()
      if (result.canceled) return { ok: true, value: { state: 'cancelled' } }
      const target = result.filePath
      if (!path.isAbsolute(target) || path.extname(target).toLowerCase() !== '.' + format ||
        /[:\0]/.test(target.slice(path.parse(target).root.length))) {
        return { ok: false, error: { code: 'INVALID_REQUEST', message: '请使用 .' + format + ' 扩展名保存。' } }
      }
      await write(target, format === 'md' ? serializeMarkdown(book) : serializeText(book), check)
      return { ok: true, value: { state: 'saved' } }
    } catch (error) {
      if (error === denied) return denied
      if (error instanceof AppError && error.code === 'BOOK_NOT_FOUND') {
        return { ok: false, error: { code: 'NOT_FOUND', message: '这本书已不在书架中。' } }
      }
      return { ok: false, error: { code: 'STORAGE_FAILED', message: '无法导出，请检查保存位置后重试。' } }
    } finally { busy = false }
  }
}
