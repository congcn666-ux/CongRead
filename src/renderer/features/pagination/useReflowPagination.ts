import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import type { ReaderTypography } from '../../../shared/reader-typography'
import {
  PaginationScheduler,
  buildPaginationSnapshot,
  collectVerticalBoxesInRange,
  computePageBreakAt,
  computePreviousPageStart,
  computePageBreaksFromBoxes,
  findPageIndexForTop,
} from './engine'
import type { PageSlice, PaginationSnapshot } from './types'

const MAX_EXACT_PAGINATION_HEIGHT = 120_000

// Exclude the last page spacer so repeated measurements never create extra pages.
function documentHeight(el: HTMLElement) {
  return el.scrollHeight - (el.querySelector<HTMLElement>('[data-page-spacer]')?.offsetHeight ?? 0)
}

export interface UseReflowPaginationOptions {
  readonly enabled: boolean
  readonly bookKey: string | null
  readonly isEpub: boolean
  readonly scrollRef: RefObject<HTMLDivElement | null>
  readonly typography: ReaderTypography
  readonly onReflow?: (generation: number) => void
  readonly contentVersion: number
}

export interface ReflowPaginationController {
  readonly snapshot: PaginationSnapshot | null
  readonly exactPagesRef: RefObject<readonly PageSlice[] | null>
  readonly bottomClipPx: number
  readonly viewportHeightPx: number
  readonly tailSpace: number
  turn(direction: 1 | -1): boolean
  recompute(): void
  syncToScrollTop(scrollTop: number): PaginationSnapshot | null
  cancelPending(): void
}

export function useReflowPagination({
  enabled,
  bookKey,
  isEpub,
  scrollRef,
  typography,
  contentVersion,
  onReflow,
}: UseReflowPaginationOptions): ReflowPaginationController {
  const beforeReflow = useRef(onReflow)
  useLayoutEffect(() => { beforeReflow.current = onReflow })
  const measuredBook = useRef<string | null>(null)
  const measuring = useRef(false)
  const schedulerRef = useRef<PaginationScheduler | null>(null)
  if (!schedulerRef.current) schedulerRef.current = new PaginationScheduler()

  const exactPagesRef = useRef<readonly PageSlice[] | null>(null)
  const [tailSpace, setTailSpace] = useState(0)
  const [snapshot, setSnapshot] = useState<PaginationSnapshot | null>(null)
  const [viewportHeightPx, setViewportHeightPx] = useState(0)

  const measureCurrentSnapshot = useCallback((
    scroll: HTMLDivElement,
    scrollTop: number,
    exactPages: readonly PageSlice[] | null,
    generation: number,
  ): PaginationSnapshot => {
    const viewportHeight = Math.max(1, scroll.clientHeight)
    const contentHeight = Math.max(viewportHeight, documentHeight(scroll))
    if (exactPages && exactPages.length > 0) {
      return buildPaginationSnapshot({
        scrollTop,
        viewportHeight,
        contentHeight,
        exactPages,
        calculating: false,
        generation,
      })
    }
    const boxes = collectVerticalBoxesInRange(
      scroll,
      Math.max(0, scrollTop - viewportHeight),
      scrollTop + viewportHeight * 2,
    )
    const currentBreak = computePageBreakAt(boxes, scrollTop, viewportHeight, contentHeight)
    return buildPaginationSnapshot({
      scrollTop,
      viewportHeight,
      contentHeight,
      exactPages: null,
      clipHeight: currentBreak.clipHeight,
      calculating: false,
      generation,
    })
  }, [])

  const recompute = useCallback(() => {
    const scheduler = schedulerRef.current!
    if (!enabled || !bookKey) {
      scheduler.cancel()
      measuredBook.current = null
      measuring.current = false
      exactPagesRef.current = null
      setSnapshot(null)
      return
    }
    const scroll = scrollRef.current
    if (!scroll) return

    const nextGeneration = scheduler.currentGeneration + 1
    if (measuredBook.current === bookKey) beforeReflow.current?.(nextGeneration)
    measuredBook.current = bookKey
    measuring.current = true
    const initialViewport = Math.max(1, scroll.clientHeight)
    setViewportHeightPx(initialViewport)

    setSnapshot(prev => prev
      ? Object.freeze({ ...prev, calculating: true, generation: nextGeneration })
      : buildPaginationSnapshot({
        scrollTop: scroll.scrollTop,
        viewportHeight: initialViewport,
        contentHeight: Math.max(initialViewport, documentHeight(scroll)),
        calculating: true,
        generation: nextGeneration,
      }))

    scheduler.schedule((isCancelled, generation) => {
      if (isCancelled()) return null
      const el = scrollRef.current
      if (!el) return null
      const viewportHeight = Math.max(1, el.clientHeight)
      const contentHeight = Math.max(viewportHeight, documentHeight(el))
      setViewportHeightPx(viewportHeight)

      // Bounded documents (EPUB or moderate-length TXT) compute exact full page slices;
      // multi-megabyte virtualized TXT uses bounded viewport sampling to avoid blocking layout.
      let exactPages: readonly PageSlice[] | null = null
      if (isEpub || contentHeight <= MAX_EXACT_PAGINATION_HEIGHT) {
        const boxes = collectVerticalBoxesInRange(el, 0, contentHeight + viewportHeight)
        if (isCancelled()) return null
        exactPages = computePageBreaksFromBoxes(boxes, viewportHeight, contentHeight)
      }
      if (isCancelled()) return null

      const last = exactPages?.[exactPages.length - 1]
      setTailSpace(last ? Math.max(0, Math.ceil(last.startTop + viewportHeight - contentHeight)) : 0)
      exactPagesRef.current = exactPages
      const next = measureCurrentSnapshot(el, el.scrollTop, exactPages, generation)
      measuring.current = false
      setSnapshot(next)
      return next
    })
  }, [bookKey, enabled, isEpub, measureCurrentSnapshot, scrollRef])

  const syncToScrollTop = useCallback((scrollTop: number): PaginationSnapshot | null => {
    if (!enabled || measuring.current) return null
    const scroll = scrollRef.current
    if (!scroll) return null
    const exactPages = exactPagesRef.current
    const generation = schedulerRef.current?.currentGeneration ?? 0
    if (exactPages && exactPages.length > 0) {
      const idx = findPageIndexForTop(exactPages, scrollTop)
      const slice = exactPages[idx]!
      const next: PaginationSnapshot = Object.freeze({
        currentPage: idx + 1,
        totalPages: exactPages.length,
        atStart: idx === 0,
        atEnd: idx >= exactPages.length - 1,
        startTop: slice.startTop,
        clipHeight: slice.clipHeight,
        calculating: false,
        generation,
      })
      setSnapshot(next)
      return next
    }
    const next = measureCurrentSnapshot(scroll, scrollTop, null, generation)
    setSnapshot(next)
    return next
  }, [enabled, measureCurrentSnapshot, scrollRef])

  const turn = (direction: 1 | -1) => {
    const el = scrollRef.current
    if (!enabled || measuring.current || !el || !snapshot || snapshot.calculating) return false
    const top = el.scrollTop
    const pages = exactPagesRef.current
    let target: number
    if (pages) {
      const page = pages[findPageIndexForTop(pages, top) + direction]
      if (!page) return false
      target = page.startTop
    } else {
      const height = el.clientHeight
      const boxes = collectVerticalBoxesInRange(el, Math.max(0, top - height), top + height * 2)
      target = direction > 0
        ? computePageBreakAt(boxes, top, height, el.scrollHeight).nextStart
        : computePreviousPageStart(boxes, top, height)
      target = Math.min(target, Math.max(0, el.scrollHeight - height))
    }
    el.scrollTop = Math.round(target)
    if (el.scrollTop === top) return false
    syncToScrollTop(el.scrollTop)
    return true
  }

  const cancelPending = useCallback(() => {
    schedulerRef.current?.cancel()
  }, [])

  useLayoutEffect(() => {
    recompute()
    const scroll = scrollRef.current
    if (!enabled || !bookKey || !scroll || typeof ResizeObserver !== 'function') {
      return () => schedulerRef.current?.cancel()
    }
    let lastWidth = scroll.clientWidth
    let lastHeight = scroll.clientHeight
    const observer = new ResizeObserver(() => {
      if (scroll.clientWidth === lastWidth && scroll.clientHeight === lastHeight) return
      lastWidth = scroll.clientWidth
      lastHeight = scroll.clientHeight
      recompute()
    })
    observer.observe(scroll)
    return () => {
      observer.disconnect()
      schedulerRef.current?.cancel()
    }
  }, [
    enabled,
    bookKey,
    isEpub,
    contentVersion,
    typography.fontFamily,
    typography.fontSize,
    typography.lineHeight,
    typography.paragraphSpacing,
    typography.contentWidth,
    typography.textAlign,
    recompute,
    scrollRef,
  ])

  const bottomClipPx = enabled && snapshot && viewportHeightPx > 0
    ? Math.max(0, Math.floor(viewportHeightPx - snapshot.clipHeight))
    : 0

  return {
    snapshot,
    turn,
    tailSpace,
    exactPagesRef,
    bottomClipPx,
    viewportHeightPx,
    recompute,
    syncToScrollTop,
    cancelPending,
  }
}
