import { BrowserWindow, powerMonitor, type IpcMainInvokeEvent, type WebContents } from 'electron'
import type { ReadingActivityResponse, ReadingClearResponse, ReadingSummaryResponse } from '../../shared/ipc'
import { isReadingActivityRequest, isReadingClearRequest, isReadingSummaryRequest } from '../../shared/validation'
import type { RepositoryContext } from '../services/repository-contracts'
import { ReadingSession } from '../services/reading-stats/session'
import { assertTrustedSender } from './trusted-sender'

export function readingActivityHandler(repositories?: RepositoryContext) {
  const store = repositories?.readingSessions
  const readers = new Map<WebContents, {
    bookId: string
    length: number
    session: ReadingSession
    close: (offset?: number) => void
  }>()

  function activity(event: IpcMainInvokeEvent, request: unknown): ReadingActivityResponse {
    try { assertTrustedSender(event) } catch {
      return { ok: false, error: { code: 'PERMISSION_DENIED', message: '不允许此阅读统计请求。' } }
    }
    if (!isReadingActivityRequest(request)) {
      return { ok: false, error: { code: 'INVALID_REQUEST', message: '阅读活动无效。' } }
    }
    const { sender } = event
    const { signal, bookId, offset } = request
    const reader = readers.get(sender)
    if (signal !== 'start') {
      if (!reader || reader.bookId !== bookId || offset > reader.length) return { ok: true, value: false }
      if (signal === 'end') reader.close(offset)
      else reader.session.signal(signal, offset)
      return { ok: true, value: true }
    }

    const window = BrowserWindow.fromWebContents(sender)
    if (!window || !store || !repositories) return { ok: true, value: false }
    let book
    try { book = repositories.library.getIndexFactSnapshot(bookId) }
    catch { return { ok: false, error: { code: 'NOT_FOUND', message: '暂时无法读取这本书。' } } }
    if (book.deletedAt || offset > book.contentLength) return { ok: true, value: false }
    reader?.close()
    const session = new ReadingSession(bookId, window.isVisible(), window.isFocused(), point => store.save(point))
    let suspended = false
    let locked = false
    const focus = () => session.signal('focus')
    const blur = () => session.signal('blur')
    const onSuspend = () => {
      suspended = true
      session.signal('suspend')
    }
    const onResume = () => {
      suspended = false
      if (!locked) session.signal('resume')
    }
    const onLock = () => {
      locked = true
      session.signal('suspend')
    }
    const onUnlock = () => {
      locked = false
      if (!suspended) session.signal('resume')
    }
    let closed = false
    const unload = () => close()
    const close = (offset?: number) => {
      if (closed) return
      closed = true
      session.signal('end', offset)
      readers.delete(sender)
      powerMonitor
        .off('suspend', onSuspend)
        .off('resume', onResume)
        .off('lock-screen', onLock)
        .off('unlock-screen', onUnlock)
      try {
        if (!window.isDestroyed()) window.off('focus', focus).off('blur', blur)
      } catch { /* Window may already be destroyed during crash or forced close. */ }
      try {
        if (!sender.isDestroyed()) {
          sender.off('destroyed', unload).off('render-process-gone', unload).off('did-start-loading', unload)
        }
      } catch { /* WebContents may already be destroyed. */ }
    }
    window.on('focus', focus).on('blur', blur)
    powerMonitor
      .on('suspend', onSuspend)
      .on('resume', onResume)
      .on('lock-screen', onLock)
      .on('unlock-screen', onUnlock)
    sender.on('destroyed', unload).on('render-process-gone', unload).on('did-start-loading', unload)
    readers.set(sender, { session, bookId, length: book.contentLength, close })
    return { ok: true, value: true }
  }

  function summary(event: IpcMainInvokeEvent, request: unknown): ReadingSummaryResponse {
    try { assertTrustedSender(event) } catch {
      return { ok: false, error: { code: 'PERMISSION_DENIED', message: '不允许此阅读统计请求。' } }
    }
    if (!isReadingSummaryRequest(request)) {
      return { ok: false, error: { code: 'INVALID_REQUEST', message: '统计范围无效。' } }
    }
    if (!store) return { ok: false, error: { code: 'UNSUPPORTED_FORMAT', message: '当前书库不支持阅读统计。' } }
    try { return { ok: true, value: store.summary(Date.now(), request.range) } }
    catch { return { ok: false, error: { code: 'STORAGE_FAILED', message: '暂时无法读取阅读统计，请重试。' } } }
  }

  function clear(event: IpcMainInvokeEvent, request: unknown): ReadingClearResponse {
    try { assertTrustedSender(event) } catch {
      return { ok: false, error: { code: 'PERMISSION_DENIED', message: '不允许此阅读统计请求。' } }
    }
    if (!isReadingClearRequest(request)) {
      return { ok: false, error: { code: 'INVALID_REQUEST', message: '请先确认清除统计。' } }
    }
    if (!store) return { ok: false, error: { code: 'UNSUPPORTED_FORMAT', message: '当前书库不支持阅读统计。' } }
    if (readers.size) return { ok: false, error: { code: 'CONFLICT', message: '请先退出阅读再清除统计。' } }
    try {
      store.clear()
      return { ok: true, value: true }
    } catch { return { ok: false, error: { code: 'STORAGE_FAILED', message: '未能清除阅读统计，请重试。' } } }
  }

  return { activity, summary, clear, dispose: () => { for (const reader of [...readers.values()]) reader.close() } }
}
