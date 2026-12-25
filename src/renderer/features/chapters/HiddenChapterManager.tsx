import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual'
import { useEffect, useRef, useState } from 'react'
import { MAX_CHAPTER_PAGE_SIZE, type ChapterHiddenChoice } from '../../../shared/chapters/contracts'
import { useLocale, useTr } from '../../i18n'
import type { useHiddenChapters } from './useHiddenChapters'

interface Props {
  bookId: string
  hidden: ReturnType<typeof useHiddenChapters>
  onClose(): void
}

export function HiddenChapterManager({ bookId, hidden, onClose }: Props) {
  const locale = useLocale()
  const tr = useTr()
  const [items, setItems] = useState<readonly ChapterHiddenChoice[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [focused, setFocused] = useState(-1)
  const list = useRef<HTMLDivElement>(null), back = useRef<HTMLButtonElement>(null)
  const buttons = useRef(new Map<number, HTMLButtonElement>())
  const generation = useRef(0), busy = useRef(false), alive = useRef(false)
  const wanted = useRef<number | null>(null)
  const pendingFocus = useRef<number | null>(null)
  const loadedStatus = useRef(hidden.status)
  const revision = hidden.status?.revision
  useEffect(() => {
    alive.current = true; back.current?.focus(); void hidden.refresh()
    return () => { alive.current = false; ++generation.current }
  }, [hidden.refresh])

  useEffect(() => {
    const token = ++generation.current
    if (list.current?.contains(document.activeElement)) { pendingFocus.current = focused; back.current?.focus() }
    setItems([]); setCursor(null); setFocused(-1); setError(null)
    if (!revision) { setLoading(false); return }
    busy.current = true; setLoading(true)
    void window.congRead.chapters.hiddenPage({ schemaVersion: 1, bookId, revision,
      cursor: null, pageSize: MAX_CHAPTER_PAGE_SIZE }).then((response) => {
      if (token !== generation.current) return
      if (!response.ok) {
        setError(response.error.code === 'CONFLICT'
          ? (locale === 'en' ? 'Hidden chapters changed. Please reload.' : '已隐藏章节已变化，请重新加载。')
          : (locale === 'en' ? 'Unable to load hidden chapters. Please try again.' : '无法加载已隐藏章节，请重试。'))
        return
      }
      setItems(response.value.items); setCursor(response.value.nextCursor)
    }).catch(() => {
      if (token === generation.current) {
        setError(locale === 'en' ? 'Unable to load hidden chapters. Please try again.' : '无法加载已隐藏章节，请重试。')
      }
    }).finally(() => { if (token === generation.current) { loadedStatus.current = hidden.status; busy.current = false; setLoading(false) } })
    return () => { ++generation.current }
  }, [bookId, hidden.status, locale])

  const loadMore = async () => {
    if (!revision || !cursor || busy.current) return
    const token = generation.current
    busy.current = true; setLoading(true); setError(null)
    try {
      const response = await window.congRead.chapters.hiddenPage({ schemaVersion: 1, bookId, revision,
        cursor, pageSize: MAX_CHAPTER_PAGE_SIZE })
      if (token !== generation.current) return
      if (!response.ok) {
        setError(response.error.code === 'CONFLICT'
          ? tr('已隐藏章节已变化，请重新加载。', 'Hidden chapters changed. Please reload.')
          : tr('无法加载已隐藏章节，请重试。', 'Unable to load hidden chapters. Please try again.'))
        return
      }
      setItems((previous) => [...previous, ...response.value.items]); setCursor(response.value.nextCursor)
    } catch { if (token === generation.current) setError(tr('无法加载已隐藏章节，请重试。', 'Unable to load hidden chapters. Please try again.')) }
    finally { if (token === generation.current) { busy.current = false; setLoading(false) } }
  }
  const virtualizer = useVirtualizer({ count: items.length, getScrollElement: () => list.current,
    estimateSize: () => 64, overscan: 5, getItemKey: (index) => items[index].startOffset,
    rangeExtractor: (range) => {
      const visible = defaultRangeExtractor(range)
      return focused >= 0 && focused < items.length && !visible.includes(focused)
        ? [...visible, focused].sort((a, b) => a - b) : visible
    } })
  const moveFocus = (index: number) => {
    if (index >= items.length && cursor) { wanted.current = items.length; void loadMore(); return }
    if (!items.length) return
    const next = Math.max(0, Math.min(items.length - 1, index))
    wanted.current = next; setFocused(next); virtualizer.scrollToIndex(next, { align: 'auto' })
    const button = buttons.current.get(next)
    if (button) { button.focus({ preventScroll: true }); wanted.current = null }
  }
  useEffect(() => {
    if (loading || loadedStatus.current !== hidden.status) return
    if (pendingFocus.current !== null) {
      const index = pendingFocus.current; pendingFocus.current = null
      if (document.activeElement === back.current && index <= items.length) moveFocus(index)
    } else if (wanted.current !== null && wanted.current < items.length) moveFocus(wanted.current)
  }, [items, loading, focused])

  return <section className="hidden-chapter-manager" aria-label={tr('已隐藏章节管理', 'Manage hidden chapters')}
    onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); onClose() } }}>
    <div className="chapter-manager-heading"><h3>{tr('已隐藏章节', 'Hidden Chapters')}</h3>
      <button className="toolbar-button" type="button" ref={back} onClick={onClose}>{tr('返回目录', 'Back to Contents')}</button></div>
    <p className="chapter-summary">{hidden.status
      ? (locale === 'en' ? `${hidden.status.count} hidden` : `共 ${hidden.status.count} 项`)
      : tr('正在读取隐藏记录…', 'Loading hidden chapters…')}</p>
    <div className="chapter-list-scroll" ref={list} data-testid="hidden-chapter-list-scroll" aria-busy={loading || hidden.pending}
      onKeyDown={(event) => {
        if (!items.length || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
        event.preventDefault()
        moveFocus(event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : focused + (event.key === 'ArrowDown' ? 1 : -1))
      }}>
      <ol className="chapter-list" aria-label={tr('已隐藏章节', 'Hidden chapters')} style={{ height: virtualizer.getTotalSize() }}>
        {virtualizer.getVirtualItems().map((row) => {
          const item = items[row.index]
          return <li key={item.startOffset} className="chapter-row hidden-chapter-row" style={{ transform: `translateY(${row.start}px)` }}
            aria-posinset={row.index + 1} aria-setsize={hidden.status?.count}>
            <span className="hidden-chapter-title" title={item.title}>{item.title}
              {!item.recognized && <small>{tr('目前未识别为章节', 'Not currently detected as a chapter')}</small>}</span>
            <button type="button" className="toolbar-button chapter-action"
              aria-label={locale === 'en' ? `Restore ${item.title}` : `恢复 ${item.title}`}
              aria-disabled={hidden.pending || loading || loadedStatus.current !== hidden.status}
              tabIndex={focused === row.index || (focused === -1 && row.index === 0) ? 0 : -1}
              ref={(element) => { if (element) buttons.current.set(row.index, element); else buttons.current.delete(row.index) }}
              onFocus={() => setFocused(row.index)} onClick={() => {
                if (hidden.pending || loading || loadedStatus.current !== hidden.status || !loadedStatus.current) return
                const button = buttons.current.get(row.index)
                void hidden.restore(item, loadedStatus.current.revision, () => {
                  if (alive.current && document.activeElement === button) {
                    pendingFocus.current = row.index; back.current?.focus()
                  }
                })
              }}>{tr('恢复', 'Restore')}</button>
          </li>
        })}
      </ol>
      {loading && <p className="chapter-message" role="status">{tr('正在加载已隐藏章节…', 'Loading hidden chapters…')}</p>}
      {!loading && !error && hidden.status?.count === 0 && <p className="chapter-message">{tr('没有已隐藏章节。', 'No hidden chapters.')}</p>}
    </div>
    <div className="chapter-manager-footer">
      {error && <p className="chapter-error" role="alert">{error}</p>}
      {cursor && <button type="button" className="secondary-button" disabled={loading || hidden.pending} onClick={() => void loadMore()}>
        {tr('加载更多已隐藏章节', 'Load more hidden chapters')}
      </button>}
      <button type="button" className="toolbar-button" disabled={hidden.pending} onClick={() => { setError(null); void hidden.refresh() }}>
        {tr('重新加载已隐藏章节', 'Reload hidden chapters')}
      </button>
    </div>
  </section>
}
