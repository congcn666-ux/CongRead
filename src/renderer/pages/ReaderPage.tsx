import { useVirtualizer } from '@tanstack/react-virtual'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { BookContent } from '../../shared/models'
import { MAX_FONT_SIZE, MIN_FONT_SIZE } from '../../shared/models'
import { findBlockIndexForOffset, splitTextIntoBlocks } from '../../shared/text'
import { ErrorBanner } from '../components/ErrorBanner'
import { setCloseFlush } from '../services/close-coordinator'
import { useAppStore } from '../stores/app-store'

const SAVE_DELAY_MS = 1_500

export function ReaderPage() {
  const {
    selectedBookId,
    fontSize,
    error,
    setFontSize,
    returnToLibrary,
    updateBook,
    setError,
  } = useAppStore()
  const [content, setContent] = useState<BookContent | null>(null)
  const [loading, setLoading] = useState(true)
  const [readingPercentage, setReadingPercentage] = useState(0)
  const scrollElementRef = useRef<HTMLDivElement>(null)
  const pendingAnchorRef = useRef(0)
  const scrollRevisionRef = useRef(0)
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const blocks = useMemo(() => splitTextIntoBlocks(content?.text ?? ''), [content?.text])
  const virtualizer = useVirtualizer({
    count: blocks.length,
    getScrollElement: () => scrollElementRef.current,
    estimateSize: () => fontSize * 4.5,
    overscan: 8,
    getItemKey: (index) => blocks[index]?.id ?? index,
  })

  const saveProgress = useCallback(async () => {
    if (!selectedBookId) return
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current)
      saveTimerRef.current = null
    }
    const result = await window.congRead.updateProgress({
      bookId: selectedBookId,
      anchorOffset: pendingAnchorRef.current,
    })
    if (result.ok) updateBook(result.value)
    else setError(result.error.message)
  }, [selectedBookId, setError, updateBook])

  const scheduleSave = useCallback(() => {
    if (saveTimerRef.current) return
    saveTimerRef.current = setTimeout(() => void saveProgress(), SAVE_DELAY_MS)
  }, [saveProgress])

  useEffect(() => {
    let active = true
    if (!selectedBookId) return
    setLoading(true)
    void window.congRead.readBook(selectedBookId).then((result) => {
      if (!active) return
      if (!result.ok) {
        setError(result.error.message)
        setLoading(false)
        return
      }
      pendingAnchorRef.current = result.value.book.progress.anchorOffset
      setReadingPercentage(result.value.book.progress.percentage)
      setContent(result.value)
      setLoading(false)
    })
    return () => {
      active = false
    }
  }, [selectedBookId, setError])

  useEffect(() => {
    if (!content || blocks.length === 0) return
    const index = findBlockIndexForOffset(blocks, content.book.progress.anchorOffset)
    const revision = scrollRevisionRef.current
    const frame = requestAnimationFrame(() => {
      if (scrollRevisionRef.current === revision) virtualizer.scrollToIndex(index, { align: 'start' })
    })
    return () => cancelAnimationFrame(frame)
  }, [blocks, content, virtualizer])

  useEffect(() => {
    const flush = () => void saveProgress()
    window.addEventListener('blur', flush)
    window.addEventListener('beforeunload', flush)
    return () => {
      window.removeEventListener('blur', flush)
      window.removeEventListener('beforeunload', flush)
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
    }
  }, [saveProgress])

  useEffect(() => setCloseFlush(saveProgress), [saveProgress])

  const handleScroll = () => {
    const scrollElement = scrollElementRef.current
    if (!scrollElement) return
    scrollRevisionRef.current += 1
    const scrollTop = scrollElement.scrollTop
    const scrollableDistance = Math.max(0, scrollElement.scrollHeight - scrollElement.clientHeight)
    const isAtBottom = scrollableDistance > 0 && scrollTop >= scrollableDistance - 1
    const visiblePercentage = scrollableDistance === 0
      ? 100
      : Math.min(100, Math.max(0, Math.round((scrollTop / scrollableDistance) * 1_000) / 10))
    setReadingPercentage(isAtBottom ? 100 : visiblePercentage)

    const visible = virtualizer.getVirtualItems().find((item) => item.end >= scrollTop)
    if (isAtBottom && content) {
      pendingAnchorRef.current = content.text.length
      scheduleSave()
    } else if (visible && blocks[visible.index]) {
      pendingAnchorRef.current = blocks[visible.index].startOffset
      scheduleSave()
    }
  }

  const changeFontSize = async (nextSize: number) => {
    const anchor = pendingAnchorRef.current
    const revision = scrollRevisionRef.current
    await setFontSize(nextSize)
    requestAnimationFrame(() => {
      virtualizer.measure()
      if (scrollRevisionRef.current === revision) {
        virtualizer.scrollToIndex(findBlockIndexForOffset(blocks, anchor), { align: 'start' })
      }
    })
  }

  const leaveReader = async () => {
    await saveProgress()
    await returnToLibrary()
  }

  if (loading) {
    return <main className="reader-loading" aria-busy="true">正在打开书籍…</main>
  }

  if (!content) {
    return (
      <main className="reader-loading">
        <ErrorBanner message={error ?? '无法打开书籍。'} onDismiss={() => setError(null)} />
        <button className="secondary-button" type="button" onClick={() => void returnToLibrary()}>返回书架</button>
      </main>
    )
  }

  return (
    <main className="reader-page">
      <header className="reader-toolbar">
        <div
          className="reading-progress-track"
          role="progressbar"
          aria-label="阅读进度"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={readingPercentage}
          aria-valuetext={`${Math.round(readingPercentage)}%`}
        >
          <span style={{ width: `${readingPercentage}%` }} />
        </div>
        <button className="toolbar-button back-button" type="button" onClick={() => void leaveReader()}>
          <span aria-hidden="true">←</span> 书架
        </button>
        <h1 title={content.book.title}>{content.book.title}</h1>
        <div className="reader-tools">
          <div className="font-controls" aria-label="字号设置">
            <button
              className="toolbar-button font-small"
              type="button"
              aria-label="减小字号"
              disabled={fontSize <= MIN_FONT_SIZE}
              onClick={() => void changeFontSize(fontSize - 2)}
            >A</button>
            <span aria-live="polite">{fontSize}</span>
            <button
              className="toolbar-button font-large"
              type="button"
              aria-label="增大字号"
              disabled={fontSize >= MAX_FONT_SIZE}
              onClick={() => void changeFontSize(fontSize + 2)}
            >A</button>
          </div>
          <span className="reading-progress-label">{Math.round(readingPercentage)}%</span>
        </div>
      </header>
      <ErrorBanner message={error} onDismiss={() => setError(null)} />
      <div className="reader-scroll" ref={scrollElementRef} onScroll={handleScroll} data-testid="reader-scroll">
        <article
          className="reader-content"
          style={{ height: `${virtualizer.getTotalSize()}px`, fontSize: `${fontSize}px` }}
          aria-label={content.book.title}
        >
          {virtualizer.getVirtualItems().map((virtualItem) => {
            const block = blocks[virtualItem.index]
            return (
              <p
                key={block.id}
                ref={virtualizer.measureElement}
                data-index={virtualItem.index}
                className="text-block"
                style={{ transform: `translateY(${virtualItem.start}px)` }}
              >
                {block.text}
              </p>
            )
          })}
        </article>
      </div>
    </main>
  )
}
