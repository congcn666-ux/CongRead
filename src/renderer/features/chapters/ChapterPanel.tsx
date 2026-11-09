import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ChapterItem } from '../../../shared/chapters/contracts'
import { MAX_CHAPTER_PAGE_SIZE } from '../../../shared/chapters/contracts'
import { ChapterAnalysisStatus } from './ChapterAnalysisStatus'
import { useChapterStatus } from './useChapterStatus'
import { useCurrentChapter, type ChapterPositionSource } from './useCurrentChapter'

interface Props {
  bookId: string
  positionSource?: ChapterPositionSource
  onClose(): void
  onNavigate(item: ChapterItem, revision: string, current: () => boolean): Promise<string | null>
}

/** A mounted panel owns its requests; closing/reopening never reuses an old response. */
export function ChapterPanel({ bookId, positionSource, onClose, onNavigate }: Props) {
  const { status, loading: statusLoading, error: statusError, subscriptionError, checkVersion,
    refresh, cancel, cancelling, cancelError } = useChapterStatus(bookId)
  const [items, setItems] = useState<readonly ChapterItem[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [focused, setFocused] = useState(-1)
  const [jumping, setJumping] = useState(false)
  const [currentRetry, setCurrentRetry] = useState(0)
  const generation = useRef(0)
  const navigation = useRef(0)
  const busy = useRef(false)
  const listRef = useRef<HTMLDivElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const focusClose = useCallback(() => closeRef.current?.focus(), [])
  const buttons = useRef(new Map<number, HTMLButtonElement>())
  const wantedFocus = useRef<number | null>(null)
  const appliedDirectory = useRef<string | null>(null)
  const forceReload = useRef(false)
  const facts = status?.facts
  const directoryKey = facts ? JSON.stringify([bookId, facts]) : null
  const readyRevision = facts?.state === 'ready' ? facts.revision : null
  const refreshDirectory = useCallback(() => {
    forceReload.current = true
    refresh()
  }, [refresh])
  const { chapter: currentChapter, error: currentError } = useCurrentChapter(bookId, readyRevision,
    facts?.state === 'ready' ? facts.visibleCount : 0, positionSource, refresh, currentRetry)

  useEffect(() => {
    if (directoryKey === null || (appliedDirectory.current === directoryKey && !forceReload.current)) return
    appliedDirectory.current = directoryKey
    forceReload.current = false
    // Replacing virtual rows must not discard keyboard focus into the page body.
    if (closeRef.current?.closest('nav')?.contains(document.activeElement)) closeRef.current.focus()
    const token = ++generation.current
    ++navigation.current
    busy.current = true
    setLoading(true); setJumping(false); setError(null); setItems([]); setCursor(null); setFocused(-1)
    wantedFocus.current = null
    if (listRef.current) listRef.current.scrollTop = 0
    const load = async () => {
      try {
        if (facts?.state !== 'ready' || facts.visibleCount === 0) return
        const page = await window.congRead.chapters.page({ schemaVersion: 1, bookId,
          revision: facts.revision, cursor: null, pageSize: MAX_CHAPTER_PAGE_SIZE })
        if (token !== generation.current) return
        if (!page.ok) { setError(page.error.message); return }
        setItems(page.value.items); setCursor(page.value.nextCursor)
      } catch { if (token === generation.current) setError('无法加载目录，请重试。') }
      finally { if (token === generation.current) { busy.current = false; setLoading(false) } }
    }
    void load()
    // Status progress checks deliberately keep this effect's page request alive.
  }, [bookId, directoryKey, checkVersion])

  useEffect(() => {
    closeRef.current?.focus()
    appliedDirectory.current = null; forceReload.current = false
    setItems([]); setCursor(null); setFocused(-1); setLoading(true); setError(null); setJumping(false)
    wantedFocus.current = null
    return () => { ++generation.current; ++navigation.current }
  }, [bookId])

  const loadMore = async () => {
    if (busy.current || !cursor || status?.facts.state !== 'ready') return
    const token = generation.current
    busy.current = true; setLoading(true); setError(null)
    try {
      const page = await window.congRead.chapters.page({ schemaVersion: 1, bookId,
        revision: status.facts.revision, cursor, pageSize: MAX_CHAPTER_PAGE_SIZE })
      if (token !== generation.current) return
      if (!page.ok) {
        if (page.error.code === 'CONFLICT') { refreshDirectory(); return }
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
      if (message === 'conflict') { setJumping(false); refreshDirectory(); return }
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
      {status?.facts.state === 'ready' && positionSource && <p className="chapter-current" role="status" aria-label="当前章节">
        {status.facts.visibleCount === 0 ? '当前书籍没有可用章节。' : currentChapter === undefined ? '正在确认当前章节…'
          : currentChapter === null ? '当前位置：前言或章节之外' : `当前章节：${currentChapter.title}`}
      </p>}
      <div className="chapter-list-scroll" ref={listRef} data-testid="chapter-list-scroll" aria-busy={loading || statusLoading}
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
                aria-current={currentChapter?.id === item.id ? 'location' : undefined}
                ref={(element) => { if (element) buttons.current.set(row.index, element); else buttons.current.delete(row.index) }}
                tabIndex={focused === row.index || (focused === -1 && row.index === 0) ? 0 : -1}
                onFocus={() => setFocused(row.index)} onClick={() => void navigate(item)}>{item.title}</button>
            </li>
          })}
        </ol>
        {(statusLoading || (loading && status)) && <p className="chapter-message" role="status">正在加载目录…</p>}
        {!loading && !error && status?.facts.state === 'ready' && status.facts.visibleCount === 0 && <p className="chapter-message">未识别到章节，可继续阅读正文。</p>}
      </div>
      <div className="chapter-panel-footer">
        {error && <p className="chapter-error" role="alert">{error}</p>}
        {statusError && <p className="chapter-error" role="alert">{statusError}</p>}
        {subscriptionError && <p className="chapter-error">{subscriptionError}</p>}
        {currentError && <p className="chapter-error">{currentError}</p>}
        {status && <ChapterAnalysisStatus facts={status.facts} task={status.task} cancelling={cancelling}
          cancelError={cancelError} onCancelUnavailable={focusClose} onCancel={() => {
            if (document.activeElement?.getAttribute('aria-label') === '取消章节分析') focusClose()
            void cancel()
          }} />}
        {jumping && <p className="chapter-message" role="status">正在定位章节…</p>}
        {currentChapter && <button type="button" className="toolbar-button" onClick={() => void navigate(currentChapter)}>跳转到当前章起点</button>}
        {cursor && <button type="button" className="secondary-button" disabled={loading} onClick={() => void loadMore()}>加载更多章节</button>}
        {!statusLoading && <button type="button" className="toolbar-button" onClick={() => {
          if (currentError) setCurrentRetry((version) => version + 1)
          if (error) refreshDirectory(); else refresh()
        }}>重新加载目录</button>}
      </div>
    </nav>
  )
}
