import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { AnnotationRecord } from '../../../shared/ipc/contracts'
import type { Locator } from '../../../shared/locator'
import { ExportBook } from '../annotations/ExportBook'

interface Props {
  bookId: string
  refresh: number
  offsetFor(bookmark: AnnotationRecord): number | null
  onNavigate(offset: number): void
  locatorFor?(bookmark: AnnotationRecord): Locator | null
  onNavigateLocator?(locator: Locator): void
  onClose(): void
}

const PAGE_SIZE = 20
const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })

export function BookmarkPanel({ bookId, refresh, offsetFor, onNavigate, locatorFor, onNavigateLocator, onClose }: Props) {
  const closeButton = useRef<HTMLButtonElement>(null)
  const request = useRef(0)
  const [items, setItems] = useState<AnnotationRecord[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [busy, setBusy] = useState(true)
  const [notice, setNotice] = useState('')
  const [retry, setRetry] = useState<(() => void) | null>(null)

  const load = useCallback(async (after: string | null) => {
    const version = ++request.current
    setBusy(true)
    setNotice('')
    setRetry(null)
    const result = await window.congRead.annotations.list({ bookId, cursor: after, pageSize: PAGE_SIZE }).catch(() => null)
    if (version !== request.current) return
    if (result?.ok) {
      setItems((previous) => after ? [...previous, ...result.value.items] : result.value.items)
      setCursor(result.value.nextCursor)
    } else {
      setNotice('无法读取书签。')
      const next = result?.error.code === 'INVALID_REQUEST' ? null : after
      setRetry(() => () => void load(next))
    }
    setBusy(false)
  }, [bookId])

  useLayoutEffect(() => { closeButton.current?.focus({ preventScroll: true }) }, [])
  useEffect(() => {
    void load(null)
    return () => { ++request.current }
  }, [load, refresh])

  const remove = async (item: AnnotationRecord, button: HTMLButtonElement) => {
    const version = request.current
    setBusy(true)
    setNotice('')
    setRetry(null)
    const result = await window.congRead.annotations.deleteBookmark({ bookId, annotationId: item.id }).catch(() => null)
    if (!closeButton.current) return
    if (result?.ok) {
      if (document.activeElement === button) closeButton.current?.focus({ preventScroll: true })
      if (version === request.current) setItems((previous) => previous.filter(({ id }) => id !== item.id))
      else void load(null)
      setNotice('书签已移除。')
    } else {
      if (version !== request.current) return
      setNotice('无法删除书签。')
      setRetry(() => () => void remove(item, button))
    }
    if (version === request.current) setBusy(false)
  }

  return <aside role="region" aria-label="书签列表" id="book-bookmarks"
    className="book-search-panel bookmark-panel" onKeyDown={(event) => {
      if (event.key === 'Escape') { event.stopPropagation(); onClose() }
    }}>
    <div className="book-search-heading">
      <h2>书签</h2>
      <button ref={closeButton} className="toolbar-button" type="button" aria-label="关闭书签" onClick={onClose}>×</button>
    </div>
    <div className="book-search-status" role="status">{notice || (busy ? '正在处理书签…' : '')}</div>
    {!busy && !retry && !items.length && !cursor && <p className="book-search-status">还没有书签。</p>}
    {retry && <button className="secondary-button book-search-retry" type="button" onClick={() => {
      closeButton.current?.focus({ preventScroll: true }); retry()
    }}>重试</button>}
    {!!items.length && <ul className="book-search-snippets" aria-label="已保存书签" aria-busy={busy}>
      {items.map((item) => {
        const locator = locatorFor?.(item) ?? null
        const offset = locator ? null : offsetFor(item)
        const canNavigate = locator !== null || offset !== null
        return <li key={item.id} className="bookmark-item">
          <button type="button" className="book-search-hit" disabled={busy || !canNavigate}
            onClick={() => {
              if (locator && onNavigateLocator) onNavigateLocator(locator)
              else if (offset !== null) onNavigate(offset)
            }} aria-label={'跳转到书签：' + (item.quote || item.chapterTitle || '正文')}>
            <strong>{item.chapterTitle ?? '正文'}</strong>
            {item.quote && <span className="bookmark-excerpt">{item.quote}</span>}
            <time dateTime={item.createdAt}>{dateFormat.format(new Date(item.createdAt))}</time>
          </button>
          {!canNavigate && <span className="book-search-status">此书签无法定位。</span>}
          <button className="toolbar-button bookmark-remove" type="button"
            aria-label={'删除书签：' + (item.quote || item.chapterTitle || '正文')} aria-disabled={busy || undefined}
            onClick={(event) => { if (!busy) void remove(item, event.currentTarget) }}>删除</button>
        </li>
      })}
    </ul>}
    {cursor && <button className="secondary-button book-search-retry" type="button" disabled={busy}
      onClick={() => void load(cursor)}>加载更多书签</button>}
    <ExportBook key={bookId} bookId={bookId} />
  </aside>
}
