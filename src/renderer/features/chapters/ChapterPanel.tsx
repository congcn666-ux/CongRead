import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ChapterItem } from '../../../shared/chapters/contracts'
import { MAX_CHAPTER_PAGE_SIZE } from '../../../shared/chapters/contracts'
import { localizeMessage, useLocale, useTr } from '../../i18n'
import { ChapterAnalysisStatus } from './ChapterAnalysisStatus'
import { useChapterStatus } from './useChapterStatus'
import { useCurrentChapter, type ChapterPositionSource } from './useCurrentChapter'
import { HiddenChapterManager } from './HiddenChapterManager'
import { useHiddenChapters, type ChapterContentIdentity } from './useHiddenChapters'

interface Props {
  bookId: string
  contentIdentity?: ChapterContentIdentity
  positionSource?: ChapterPositionSource
  onClose(): void
  onNavigate(item: ChapterItem, revision: string, current: () => boolean): Promise<string | null>
}

/** A mounted panel owns its requests; closing/reopening never reuses an old response. */
export function ChapterPanel(props: Props) {
  return <ChapterPanelSession key={JSON.stringify([props.bookId, props.contentIdentity])} {...props} />
}

function ChapterPanelSession({ bookId, contentIdentity, positionSource, onClose, onNavigate }: Props) {
  const locale = useLocale()
  const tr = useTr()
  const { status, loading: statusLoading, error: statusError, subscriptionError, checkVersion,
    refresh, cancel, cancelling, cancelError } = useChapterStatus(bookId)
  const [items, setItems] = useState<readonly ChapterItem[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [focused, setFocused] = useState(-1)
  const [jumping, setJumping] = useState(false)
  const [currentRetry, setCurrentRetry] = useState(0)
  const [managing, setManaging] = useState(false)
  const [loadedGeneration, setLoadedGeneration] = useState(0)
  const generation = useRef(0)
  const navigation = useRef(0)
  const busy = useRef(false)
  const listRef = useRef<HTMLDivElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const manageRef = useRef<HTMLButtonElement>(null)
  const pendingRemovalFocus = useRef<{ index: number; generation: number } | null>(null)
  const focusClose = useCallback(() => closeRef.current?.focus(), [])
  const buttons = useRef(new Map<number, HTMLButtonElement>())
  const wantedFocus = useRef<number | null>(null)
  const appliedDirectory = useRef<string | null>(null)
  const forceReload = useRef(false)
  const facts = status?.facts
  const directoryKey = facts ? JSON.stringify([bookId, facts]) : null
  const readyRevision = facts?.state === 'ready' ? facts.revision : null
  const refreshDirectory = useCallback(() => {
    ++navigation.current
    forceReload.current = true
    setCurrentRetry((version) => version + 1)
    refresh()
  }, [refresh])
  const identity = contentIdentity ?? (facts && facts.state !== 'unsupported' ? facts : null)
  const contentMatches = !!identity && !!facts && facts.state !== 'unsupported' &&
    facts.contentHash === identity.contentHash && facts.contentLength === identity.contentLength
  const hidden = useHiddenChapters(bookId, identity, refreshDirectory)
  const { chapter: currentChapter, error: currentError } = useCurrentChapter(bookId, readyRevision,
    facts?.state === 'ready' ? facts.visibleCount : 0, positionSource, refresh, currentRetry)

  useEffect(() => {
    if (directoryKey === null || (appliedDirectory.current === directoryKey && !forceReload.current)) return
    appliedDirectory.current = directoryKey
    forceReload.current = false
    if (listRef.current?.contains(document.activeElement)) closeRef.current?.focus()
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
        if (!page.ok) { setError(localizeMessage(page.error.message, locale)); return }
        setItems(page.value.items); setCursor(page.value.nextCursor)
      } catch { if (token === generation.current) setError(locale === 'en' ? 'Unable to load table of contents. Please try again.' : '无法加载目录，请重试。') }
      finally { if (token === generation.current) { busy.current = false; setLoading(false); setLoadedGeneration(token) } }
    }
    void load()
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
        setError(localizeMessage(page.error.message, locale)); return
      }
      setItems((previous) => [...previous, ...page.value.items]); setCursor(page.value.nextCursor)
    } catch { if (token === generation.current) setError(tr('无法加载更多章节，请重试。', 'Unable to load more chapters. Please try again.')) }
    finally { if (token === generation.current) { busy.current = false; setLoading(false) } }
  }

  const virtualizer = useVirtualizer({ count: items.length, getScrollElement: () => listRef.current,
    estimateSize: () => 44, overscan: 5, getItemKey: (index) => items[index].id,
    rangeExtractor: (range) => {
      const visible = defaultRangeExtractor(range)
      return focused >= 0 && !visible.includes(focused) ? [...visible, focused].sort((a, b) => a - b) : visible
    } })

  useEffect(() => {
    if (!loading && pendingRemovalFocus.current !== null && loadedGeneration >= pendingRemovalFocus.current.generation) {
      const { index } = pendingRemovalFocus.current; pendingRemovalFocus.current = null
      if (document.activeElement === manageRef.current && items.length && index <= items.length) wantedFocus.current = Math.min(index, items.length - 1)
    }
    const index = wantedFocus.current
    if (index === null || index >= items.length) return
    setFocused(index)
    virtualizer.scrollToIndex(index, { align: 'auto' })
    const button = buttons.current.get(index)
    if (button) { button.focus({ preventScroll: true }); wantedFocus.current = null }
  }, [items, focused, loading, loadedGeneration, virtualizer])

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
    if (status?.facts.state !== 'ready' || hidden.pending) return
    const token = ++navigation.current
    const epoch = generation.current
    const current = () => navigation.current === token && generation.current === epoch
    setJumping(true); setError(null)
    try {
      const message = await onNavigate(item, status.facts.revision, current)
      if (!current()) return
      if (message === 'conflict') { setJumping(false); refreshDirectory(); return }
      setError(message ? localizeMessage(message, locale) : null)
    } catch { if (current()) setError(tr('无法跳转到该章节，请重试。', 'Unable to jump to this chapter. Please try again.')) }
    finally { if (current()) setJumping(false) }
  }

  const cancelLabel = tr('取消章节分析', 'Cancel chapter analysis')

  return (
    <nav className="chapter-panel" aria-label={tr('书籍目录', 'Table of contents')} id="book-chapters"
      onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); onClose() } }}>
      <div className="chapter-panel-heading"><h2>{tr('目录', 'Contents')}</h2>
        <button ref={closeRef} className="toolbar-button" type="button" aria-label={tr('关闭目录', 'Close contents')} onClick={onClose}>×</button>
      </div>
      {managing ? <HiddenChapterManager bookId={bookId} hidden={hidden} onClose={() => {
        setManaging(false); manageRef.current?.focus()
      }} /> : <>
      {status?.facts.state === 'ready' && <p className="chapter-summary">
        {locale === 'en' ? `${status.facts.visibleCount} chapters` : `共 ${status.facts.visibleCount} 项`}
      </p>}
      {status?.facts.state === 'ready' && positionSource && <p className="chapter-current" role="status" aria-label={tr('当前章节', 'Current chapter')}>
        {status.facts.visibleCount === 0
          ? tr('当前书籍没有可用章节。', 'No chapters available.')
          : currentChapter === undefined
            ? tr('正在确认当前章节…', 'Locating current chapter…')
            : currentChapter === null
              ? tr('当前位置：前言或章节之外', 'Current position: Preface or outside chapters')
              : (locale === 'en' ? `Current: ${currentChapter.title}` : `当前章节：${currentChapter.title}`)}
      </p>}
      <div className="chapter-list-scroll" ref={listRef} data-testid="chapter-list-scroll" aria-busy={loading || statusLoading}
        onKeyDown={(event) => {
          if (!items.length || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
          event.preventDefault()
          moveFocus(event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : focused + (event.key === 'ArrowDown' ? 1 : -1))
        }}>
        <ol className="chapter-list" aria-label={tr('章节', 'Chapters')} style={{ height: virtualizer.getTotalSize() }}>
          {virtualizer.getVirtualItems().map((row) => {
            const item = items[row.index]
            return <li key={item.id} className="chapter-row" style={{ transform: `translateY(${row.start}px)` }}
              aria-posinset={row.index + 1} aria-setsize={status?.facts.state === 'ready' ? status.facts.visibleCount : items.length}>
              <button type="button" title={item.title} className={`chapter-link chapter-level-${item.level}`}
                aria-current={currentChapter?.id === item.id ? 'location' : undefined}
                ref={(element) => { if (element) buttons.current.set(row.index, element); else buttons.current.delete(row.index) }}
                tabIndex={focused === row.index || (focused === -1 && row.index === 0) ? 0 : -1}
                onFocus={() => setFocused(row.index)} onClick={() => void navigate(item)}>{item.title}</button>
              <button type="button" className="toolbar-button chapter-action"
                aria-label={locale === 'en' ? `Hide ${item.title}` : `隐藏 ${item.title}`}
                aria-disabled={hidden.pending || !contentMatches} tabIndex={focused === row.index || (focused === -1 && row.index === 0) ? 0 : -1}
                onFocus={() => setFocused(row.index)} onClick={(event) => {
                  if (hidden.pending || !contentMatches || facts?.state !== 'ready') return
                  ++navigation.current
                  setJumping(false)
                  const rowElement = event.currentTarget.closest('li')
                  void hidden.hide(item, facts.revision, () => {
                    if (rowElement?.contains(document.activeElement)) {
                      pendingRemovalFocus.current = { index: row.index, generation: generation.current + 1 }; manageRef.current?.focus()
                    }
                  })
                }}>{tr('隐藏', 'Hide')}</button>
            </li>
          })}
        </ol>
        {(statusLoading || (loading && status)) && <p className="chapter-message" role="status">{tr('正在加载目录…', 'Loading contents…')}</p>}
        {!loading && !error && status?.facts.state === 'ready' && status.facts.visibleCount === 0 && (
          <p className="chapter-message">{tr('未识别到章节，可继续阅读正文。', 'No chapters detected. You can keep reading.')}</p>
        )}
      </div>
      </>}
      <div className="chapter-panel-footer">
        {identity && facts?.state !== 'unsupported' && <button ref={manageRef} type="button" className="toolbar-button" aria-expanded={managing}
          onClick={() => setManaging(true)}>{tr('管理已隐藏章节', 'Manage hidden chapters')}</button>}
        {!contentMatches && identity && facts && facts.state !== 'unsupported' && (
          <p className="chapter-error" role="alert">{tr('书籍内容已变化，请关闭阅读器后重新打开。', 'Book content changed. Close and reopen the reader.')}</p>
        )}
        {hidden.pending && <p className="chapter-message" role="status">{tr('正在更新章节…', 'Updating chapters…')}</p>}
        {hidden.error && <p className="chapter-error" role="alert">{localizeMessage(hidden.error, locale)}</p>}
        {hidden.notice && <p className="chapter-message" role="status">{localizeMessage(hidden.notice, locale)}</p>}
        {hidden.undo && <button type="button" className="secondary-button" aria-disabled={hidden.pending}
          onClick={() => {
            if (hidden.pending || !hidden.undo) return
            void hidden.restore(hidden.undo, hidden.undo.revision, () => {
              if (document.activeElement?.getAttribute('data-chapter-undo') === 'true') manageRef.current?.focus()
            })
          }} data-chapter-undo="true">{tr('撤销隐藏', 'Undo hide')}</button>}
        {error && <p className="chapter-error" role="alert">{localizeMessage(error, locale)}</p>}
        {statusError && <p className="chapter-error" role="alert">{localizeMessage(statusError, locale)}</p>}
        {subscriptionError && <p className="chapter-error">{localizeMessage(subscriptionError, locale)}</p>}
        {currentError && <p className="chapter-error">{localizeMessage(currentError, locale)}</p>}
        {status && <ChapterAnalysisStatus facts={status.facts} task={status.task} cancelling={cancelling}
          cancelError={cancelError} onCancelUnavailable={focusClose} onCancel={() => {
            if (document.activeElement?.getAttribute('aria-label') === cancelLabel) focusClose()
            void cancel()
          }} />}
        {jumping && <p className="chapter-message" role="status">{tr('正在定位章节…', 'Jumping to chapter…')}</p>}
        {!managing && currentChapter && <button type="button" className="toolbar-button" onClick={() => void navigate(currentChapter)}>
          {tr('跳转到当前章起点', 'Jump to chapter start')}
        </button>}
        {!managing && cursor && <button type="button" className="secondary-button" disabled={loading} onClick={() => void loadMore()}>
          {tr('加载更多章节', 'Load more chapters')}
        </button>}
        {!managing && !statusLoading && <button type="button" className="toolbar-button" onClick={() => {
          if (currentError) setCurrentRetry((version) => version + 1)
          if (error) refreshDirectory(); else refresh()
        }}>{tr('重新加载目录', 'Reload contents')}</button>}
      </div>
    </nav>
  )
}
