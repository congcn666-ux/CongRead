import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { AnnotationRecord } from '../../../shared/ipc/contracts'
import type { Locator } from '../../../shared/locator'
import { localizeMessage, useLocale, useTr } from '../../i18n'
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

export function BookmarkPanel({ bookId, refresh, offsetFor, onNavigate, locatorFor, onNavigateLocator, onClose }: Props) {
  const locale = useLocale()
  const tr = useTr()
  const dateFormat = useMemo(
    () => new Intl.DateTimeFormat(locale === 'en' ? 'en-US' : 'zh-CN', { dateStyle: 'medium', timeStyle: 'short' }),
    [locale],
  )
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
      setNotice(locale === 'en' ? 'Unable to load bookmarks.' : '无法读取书签。')
      const next = result?.error.code === 'INVALID_REQUEST' ? null : after
      setRetry(() => () => void load(next))
    }
    setBusy(false)
  }, [bookId, locale])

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
      setNotice(tr('书签已移除。', 'Bookmark removed.'))
    } else {
      if (version !== request.current) return
      setNotice(tr('无法删除书签。', 'Unable to delete bookmark.'))
      setRetry(() => () => void remove(item, button))
    }
    if (version === request.current) setBusy(false)
  }

  return <aside role="region" aria-label={tr('书签列表', 'Bookmarks')} id="book-bookmarks"
    className="book-search-panel bookmark-panel" onKeyDown={(event) => {
      if (event.key === 'Escape') { event.stopPropagation(); onClose() }
    }}>
    <div className="book-search-heading">
      <h2>{tr('书签', 'Bookmarks')}</h2>
      <button ref={closeButton} className="toolbar-button" type="button" aria-label={tr('关闭书签', 'Close bookmarks')} onClick={onClose}>×</button>
    </div>
    <div className="book-search-status" role="status">{notice || (busy ? tr('正在处理书签…', 'Loading bookmarks…') : '')}</div>
    {!busy && !retry && !items.length && !cursor && <p className="book-search-status">{tr('还没有书签。', 'No bookmarks yet.')}</p>}
    {retry && <button className="secondary-button book-search-retry" type="button" onClick={() => {
      closeButton.current?.focus({ preventScroll: true }); retry()
    }}>{tr('重试', 'Retry')}</button>}
    {!!items.length && <ul className="book-search-snippets" aria-label={tr('已保存书签', 'Saved bookmarks')} aria-busy={busy}>
      {items.map((item) => {
        const locator = locatorFor?.(item) ?? null
        const offset = locator ? null : offsetFor(item)
        const canNavigate = locator !== null || offset !== null
        const chapterLabel = item.chapterTitle ? localizeMessage(item.chapterTitle, locale) : null
        const fallbackLabel = item.quote || chapterLabel || tr('正文', 'Body')
        return <li key={item.id} className="bookmark-item">
          <button type="button" className="book-search-hit" disabled={busy || !canNavigate}
            onClick={() => {
              if (locator && onNavigateLocator) onNavigateLocator(locator)
              else if (offset !== null) onNavigate(offset)
            }} aria-label={locale === 'en' ? `Jump to bookmark: ${fallbackLabel}` : '跳转到书签：' + fallbackLabel}>
            <strong>{chapterLabel ?? tr('正文', 'Body')}</strong>
            {item.quote && <span className="bookmark-excerpt">{item.quote}</span>}
            <time dateTime={item.createdAt}>{dateFormat.format(new Date(item.createdAt))}</time>
          </button>
          {!canNavigate && <span className="book-search-status">{tr('此书签无法定位。', 'Cannot locate this bookmark.')}</span>}
          <button className="toolbar-button bookmark-remove" type="button"
            aria-label={locale === 'en' ? `Delete bookmark: ${fallbackLabel}` : '删除书签：' + fallbackLabel} aria-disabled={busy || undefined}
            onClick={(event) => { if (!busy) void remove(item, event.currentTarget) }}>{tr('删除', 'Delete')}</button>
        </li>
      })}
    </ul>}
    {cursor && <button className="secondary-button book-search-retry" type="button" disabled={busy}
      onClick={() => void load(cursor)}>{tr('加载更多书签', 'Load more bookmarks')}</button>}
    <ExportBook key={bookId} bookId={bookId} />
  </aside>
}
