import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ChapterItem, ChapterStatus } from '../../../shared/chapters/contracts'
import { MAX_CHAPTER_PAGE_SIZE } from '../../../shared/chapters/contracts'

interface Props {
  bookId: string
  onClose(): void
  onNavigate(item: ChapterItem, revision: string, current: () => boolean): Promise<string | null>
}

/** A mounted panel owns its requests; closing/reopening never reuses an old response. */
export function ChapterPanel({ bookId, onClose, onNavigate }: Props) {
  const [status, setStatus] = useState<ChapterStatus | null>(null)
  const [items, setItems] = useState<readonly ChapterItem[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [focused, setFocused] = useState(-1)
  const [jumping, setJumping] = useState(false)
  const generation = useRef(0)
  const navigation = useRef(0)
  const busy = useRef(false)
  const listRef = useRef<HTMLDivElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const buttons = useRef(new Map<number, HTMLButtonElement>())
  const wantedFocus = useRef<number | null>(null)

  const refresh = useCallback(async () => {
    // Replacing virtual rows must not discard keyboard focus into the page body.
    if (closeRef.current?.closest('nav')?.contains(document.activeElement)) closeRef.current.focus()
    const token = ++generation.current
    ++navigation.current
    busy.current = true
    setLoading(true); setJumping(false); setError(null); setItems([]); setStatus(null); setCursor(null); setFocused(-1)
    wantedFocus.current = null
    try {
      const response = await window.congRead.chapters.status({ schemaVersion: 1, bookId })
      if (token !== generation.current) return
      if (!response.ok) { setError(response.error.message); return }
      setStatus(response.value)
      if (response.value.facts.state !== 'ready' || response.value.facts.visibleCount === 0) return
      const page = await window.congRead.chapters.page({ schemaVersion: 1, bookId,
        revision: response.value.facts.revision, cursor: null, pageSize: MAX_CHAPTER_PAGE_SIZE })
      if (token !== generation.current) return
      if (!page.ok) { setError(page.error.message); return }
      setItems(page.value.items); setCursor(page.value.nextCursor)
    } catch { if (token === generation.current) setError('无法加载目录，请重试。') }
    finally { if (token === generation.current) { busy.current = false; setLoading(false) } }
  }, [bookId])

  useEffect(() => {
    closeRef.current?.focus()
    void refresh()
    return () => { ++generation.current; ++navigation.current }
  }, [refresh])

  const loadMore = async () => {
    if (busy.current || !cursor || status?.facts.state !== 'ready') return
    const token = generation.current
    busy.current = true; setLoading(true); setError(null)
    try {
      const page = await window.congRead.chapters.page({ schemaVersion: 1, bookId,
        revision: status.facts.revision, cursor, pageSize: MAX_CHAPTER_PAGE_SIZE })
      if (token !== generation.current) return
      if (!page.ok) {
        if (page.error.code === 'CONFLICT') { void refresh(); return }
        setError(page.error.message); return
      }
      setItems((previous) => [...previous, ...page.value.items]); setCursor(page.value.nextCursor)
    } catch { if (token === generation.current) setError('无法加载更多章节，请重试。') }
    finally { if (token === generation.current) { busy.current = false; setLoading(false) } }
  }

  const virtualizer = useVirtualizer({ count: items.length, getScrollElement: () => listRef.current,
    estimateSize: () => 44, overscan: 5, getItemKey: (index) => items[index].id,
    rangeExtractor: (range) => {
      const visible = defaultRangeExtractor(range)
      return focused >= 0 && !visible.includes(focused) ? [...visible, focused].sort((a, b) => a - b) : visible
    } })

  useEffect(() => {
    const index = wantedFocus.current
    if (index === null || index >= items.length) return
    setFocused(index)
    virtualizer.scrollToIndex(index, { align: 'auto' })
    const button = buttons.current.get(index)
    if (button) { button.focus({ preventScroll: true }); wantedFocus.current = null }
  }, [items, focused, virtualizer])

  const moveFocus = (index: number) => {
    if (index >= items.length && cursor) {
      wantedFocus.current = items.length
      void loadMore()
      return
    }
    const next = Math.max(0, Math.min(items.length - 1, index))
    wantedFocus.current = next
    setFocused(next)
    virtualizer.scrollToIndex(next, { align: 'auto' })
    const button = buttons.current.get(next)
    if (button) { button.focus({ preventScroll: true }); wantedFocus.current = null }
  }

  const navigate = async (item: ChapterItem) => {
    if (status?.facts.state !== 'ready') return
    const token = ++navigation.current
    const epoch = generation.current
    const current = () => navigation.current === token && generation.current === epoch
    setJumping(true); setError(null)
    try {
      const message = await onNavigate(item, status.facts.revision, current)
      if (!current()) return
      if (message === 'conflict') { await refresh(); return }
      setError(message)
    } catch { if (current()) setError('无法跳转到该章节，请重试。') }
    finally { if (current()) setJumping(false) }
  }

  return (
    <nav className="chapter-panel" aria-label="书籍目录" id="book-chapters"
      onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); onClose() } }}>
      <div className="chapter-panel-heading"><h2>目录</h2>
        <button ref={closeRef} className="toolbar-button" type="button" aria-label="关闭目录" onClick={onClose}>×</button>
      </div>
      {status?.facts.state === 'ready' && <p className="chapter-summary">共 {status.facts.visibleCount} 项</p>}
      <div className="chapter-list-scroll" ref={listRef} data-testid="chapter-list-scroll" aria-busy={loading}
        onKeyDown={(event) => {
          if (!items.length || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
          event.preventDefault()
          moveFocus(event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : focused + (event.key === 'ArrowDown' ? 1 : -1))
        }}>
        <ol className="chapter-list" aria-label="章节" style={{ height: virtualizer.getTotalSize() }}>
          {virtualizer.getVirtualItems().map((row) => {
            const item = items[row.index]
            return <li key={item.id} className="chapter-row" style={{ transform: `translateY(${row.start}px)` }}
              aria-posinset={row.index + 1} aria-setsize={status?.facts.state === 'ready' ? status.facts.visibleCount : items.length}>
              <button type="button" title={item.title} className={`chapter-link chapter-level-${item.level}`}
                ref={(element) => { if (element) buttons.current.set(row.index, element); else buttons.current.delete(row.index) }}
                tabIndex={focused === row.index || (focused === -1 && row.index === 0) ? 0 : -1}
                onFocus={() => setFocused(row.index)} onClick={() => void navigate(item)}>{item.title}</button>
            </li>
          })}
        </ol>
        {loading && <p className="chapter-message" role="status">正在加载目录…</p>}
        {!loading && !error && status?.facts.state === 'ready' && !items.length && <p className="chapter-message">未识别到章节，可继续阅读正文。</p>}
        {!loading && status?.facts.state === 'unsupported' && <p className="chapter-message">当前书籍暂不支持目录，可继续阅读正文。</p>}
        {!loading && status && ['unanalysed', 'stale'].includes(status.facts.state) && <p className="chapter-message">目录尚未就绪，可稍后重新加载。</p>}
      </div>
      <div className="chapter-panel-footer">
        {error && <p className="chapter-error" role="alert">{error}</p>}
        {jumping && <p className="chapter-message" role="status">正在定位章节…</p>}
        {cursor && <button type="button" className="secondary-button" disabled={loading} onClick={() => void loadMore()}>加载更多章节</button>}
        {!loading && (error || (status?.facts.state !== 'ready' && status?.facts.state !== 'unsupported')) &&
          <button type="button" className="toolbar-button" onClick={() => void refresh()}>重新加载目录</button>}
      </div>
    </nav>
  )
}
