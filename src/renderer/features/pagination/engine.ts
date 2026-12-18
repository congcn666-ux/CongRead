import type { PageSlice, PaginationSnapshot, VerticalBox } from './types'

const EPSILON = 0.5
const MAX_EXACT_PAGES = 20_000

function normalizeBoxes(boxes: readonly VerticalBox[]): VerticalBox[] {
  const valid: VerticalBox[] = []
  for (const box of boxes) {
    if (!Number.isFinite(box.top) || !Number.isFinite(box.bottom)) continue
    if (box.bottom <= box.top + 0.1) continue
    valid.push(box)
  }
  valid.sort((a, b) => a.top - b.top || a.bottom - b.bottom)
  return valid
}

/**
 * Given visual line/atomic boxes in content coordinates, compute the exact next page start
 * (and safe clip height for the current page) without slicing a line or atomic image in half.
 */
export function computePageBreakAt(
  sortedBoxes: readonly VerticalBox[],
  pageStart: number,
  viewportHeight: number,
  totalHeight: number,
  firstBox = 0,
): { readonly nextStart: number; readonly clipHeight: number; readonly isEnd: boolean } {
  const safeViewport = Math.max(1, viewportHeight)
  const safeStart = Math.max(0, pageStart)
  const safeTotal = Math.max(safeStart, totalHeight)
  const limit = safeStart + safeViewport

  if (safeTotal <= limit + EPSILON) {
    return { nextStart: safeTotal, clipHeight: safeViewport, isEnd: true }
  }

  let lastCompleteBottom = safeStart
  let splitTop: number | null = null
  let oversizedBottom: number | null = null

  for (let i = firstBox; i < sortedBoxes.length; i++) {
    const box = sortedBoxes[i]!
    if (box.bottom <= safeStart + EPSILON) continue
    if (box.top >= limit - EPSILON) {
      break
    }
    if (box.bottom <= limit + EPSILON) {
      if (box.bottom > lastCompleteBottom) lastCompleteBottom = box.bottom
      continue
    }
    // Box crosses the bottom edge of the viewport: [box.top < limit < box.bottom]
    if (box.top > safeStart + 1) {
      splitTop = splitTop === null ? box.top : Math.min(splitTop, box.top)
      break
    }
    // Single line or atomic block starts at/before pageStart and exceeds viewport height.
    oversizedBottom = oversizedBottom === null ? box.bottom : Math.max(oversizedBottom, box.bottom)
  }

  let nextStart: number
  let clipHeight: number

  if (splitTop !== null && splitTop > safeStart + 1) {
    // Prefer cutting right before the first overflowing line/image so nothing is clipped.
    nextStart = splitTop
    clipHeight = Math.max(1, Math.min(safeViewport, splitTop - safeStart))
  } else if (lastCompleteBottom > safeStart + 1 && oversizedBottom === null) {
    nextStart = lastCompleteBottom
    clipHeight = Math.max(1, Math.min(safeViewport, lastCompleteBottom - safeStart))
  } else {
    // Oversized single line/image or unmeasured gap: advance one full viewport to guarantee progress.
    nextStart = Math.min(safeTotal, limit)
    clipHeight = safeViewport
  }

  // Guarantee strict forward progress to prevent infinite pagination loops.
  if (nextStart <= safeStart + EPSILON) {
    nextStart = Math.min(safeTotal, safeStart + safeViewport)
    clipHeight = safeViewport
  }

  const isEnd = nextStart >= safeTotal - EPSILON
  return { nextStart, clipHeight, isEnd }
}

/**
 * Compute full page slices from sorted visual boxes for bounded reflow documents (e.g. EPUB / short TXT).
 * Purely transient: never persisted to domain data.
 */
export function computePageBreaksFromBoxes(
  boxes: readonly VerticalBox[],
  viewportHeight: number,
  totalHeight: number,
): readonly PageSlice[] {
  const safeViewport = Math.max(1, viewportHeight)
  const safeTotal = Math.max(0, totalHeight)
  if (safeTotal <= safeViewport + EPSILON) {
    return Object.freeze([
      Object.freeze({ index: 0, startTop: 0, endTop: safeTotal, clipHeight: safeViewport }),
    ])
  }

  const sorted = normalizeBoxes(boxes)
  const pages: PageSlice[] = []
  let start = 0
  let firstBox = 0

  while (pages.length < MAX_EXACT_PAGES) {
    // Skip only a completed prefix. An oversized image can still overlap the next page.
    while (firstBox < sorted.length && sorted[firstBox]!.bottom <= start + EPSILON) firstBox++
    const { nextStart, clipHeight, isEnd } = computePageBreakAt(sorted, start, safeViewport, safeTotal, firstBox)
    pages.push(Object.freeze({
      index: pages.length,
      startTop: start,
      endTop: nextStart,
      clipHeight,
    }))
    if (isEnd || nextStart >= safeTotal - EPSILON) break
    start = nextStart
  }

  return Object.freeze(pages)
}

/** Compute previous page start top given visual boxes above currentStart. */
export function computePreviousPageStart(
  boxes: readonly VerticalBox[],
  currentStart: number,
  viewportHeight: number,
): number {
  const safeStart = Math.max(0, currentStart)
  const safeViewport = Math.max(1, viewportHeight)
  if (safeStart <= EPSILON) return 0
  const candidate = Math.max(0, safeStart - safeViewport)
  if (candidate <= EPSILON) return 0

  const sorted = normalizeBoxes(boxes)
  // Find the first line whose top is >= candidate and strictly < currentStart,
  // so that flipping forward from this previous start lands cleanly at/near currentStart.
  for (const box of sorted) {
    if (box.top >= candidate - EPSILON && box.top < safeStart - 1) {
      return box.top
    }
  }
  return candidate
}

/** Binary search the 0-based page index covering a given content Y offset. */
export function findPageIndexForTop(pages: readonly PageSlice[], top: number): number {
  if (pages.length <= 1) return 0
  const clamped = Math.max(0, top)
  let low = 0
  let high = pages.length - 1
  while (low < high) {
    const mid = (low + high + 1) >> 1
    if (pages[mid]!.startTop <= clamped + EPSILON) low = mid
    else high = mid - 1
  }
  return low
}

/**
 * Derive a view-level PaginationSnapshot from either exact page slices or dynamic viewport metrics
 * (used for multi-megabyte virtualized TXT where mounting all lines is forbidden).
 */
export function buildPaginationSnapshot(params: {
  readonly scrollTop: number
  readonly viewportHeight: number
  readonly contentHeight: number
  readonly exactPages?: readonly PageSlice[] | null
  readonly clipHeight?: number
  readonly calculating?: boolean
  readonly generation?: number
}): PaginationSnapshot {
  const safeViewport = Math.max(1, params.viewportHeight)
  const safeContent = Math.max(0, params.contentHeight)
  const safeScroll = Math.max(0, params.scrollTop)
  const calculating = params.calculating ?? false
  const generation = params.generation ?? 0

  if (params.exactPages && params.exactPages.length > 0) {
    const index = findPageIndexForTop(params.exactPages, safeScroll)
    const slice = params.exactPages[index]!
    return Object.freeze({
      currentPage: index + 1,
      totalPages: params.exactPages.length,
      atStart: index === 0,
      atEnd: index >= params.exactPages.length - 1,
      startTop: slice.startTop,
      clipHeight: slice.clipHeight,
      calculating,
      generation,
    })
  }

  const effectiveStep = Math.max(1, params.clipHeight && params.clipHeight > 0 ? Math.min(safeViewport, params.clipHeight) : safeViewport)
  const maxScroll = Math.max(0, safeContent - safeViewport)
  const totalPages = safeContent <= safeViewport + EPSILON
    ? 1
    : Math.max(2, Math.ceil(safeContent / effectiveStep))
  const atStart = safeScroll <= EPSILON
  const atEnd = maxScroll <= EPSILON || safeScroll >= maxScroll - 1
  const currentPage = atStart
    ? 1
    : atEnd
      ? totalPages
      : Math.min(totalPages, Math.max(1, Math.floor((safeScroll + EPSILON) / effectiveStep) + 1))

  return Object.freeze({
    currentPage,
    totalPages,
    atStart,
    atEnd,
    startTop: safeScroll,
    clipHeight: effectiveStep,
    calculating,
    generation,
  })
}

const ATOMIC_SELECTOR = 'img, svg, hr, tr, .epub-missing-image'

function collectNodeLineBoxes(
  element: Element,
  originTop: number,
  windowMin: number,
  windowMax: number,
  out: VerticalBox[],
): void {
  const doc = element.ownerDocument
  const walker = doc.createTreeWalker(element, NodeFilter.SHOW_TEXT)
  const range = doc.createRange()
  const hasClientRects = typeof range.getClientRects === 'function'

  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!(node instanceof Text) || !node.data.trim()) continue
    if (!hasClientRects) {
      const parentRect = node.parentElement?.getBoundingClientRect()
      if (parentRect && parentRect.height > 0) {
        const top = parentRect.top - originTop
        const bottom = parentRect.bottom - originTop
        if (bottom >= windowMin && top <= windowMax) out.push({ top, bottom })
      }
      continue
    }
    range.selectNodeContents(node)
    const rects = range.getClientRects()
    for (let i = 0; i < rects.length; i++) {
      const rect = rects[i]!
      if (rect.height <= 0.5 || rect.width <= 0.5) continue
      const top = rect.top - originTop
      const bottom = rect.bottom - originTop
      if (bottom < windowMin || top > windowMax) continue
      out.push({ top, bottom })
    }
  }
}

/**
 * Sample visual line and atomic element boxes inside a scroll container within a vertical band.
 * Keeps cost strictly bounded to the requested vertical window.
 */
export function collectVerticalBoxesInRange(
  scrollElement: HTMLElement,
  rangeStart: number,
  rangeEnd: number,
): VerticalBox[] {
  const scrollRect = scrollElement.getBoundingClientRect()
  const originTop = scrollRect.top - scrollElement.scrollTop
  const boxes: VerticalBox[] = []

  // 1. Atomic unbreakable elements (images, figures, tables rows, missing placeholders)
  for (const atomic of scrollElement.querySelectorAll(ATOMIC_SELECTOR)) {
    const rect = atomic.getBoundingClientRect()
    if (rect.height <= 0.5) continue
    const top = rect.top - originTop
    const bottom = rect.bottom - originTop
    if (bottom < rangeStart || top > rangeEnd) continue
    boxes.push({ top, bottom, unbreakable: true })
  }

  // 2. Text-bearing blocks: TXT .text-block or EPUB content sections
  const blocks = scrollElement.querySelectorAll('.text-block, .congread-epub-content')
  if (blocks.length > 0) {
    for (const block of blocks) {
      const rect = block.getBoundingClientRect()
      if (rect.height <= 0.5) continue
      const top = rect.top - originTop
      const bottom = rect.bottom - originTop
      if (bottom < rangeStart || top > rangeEnd) continue
      collectNodeLineBoxes(block, originTop, rangeStart, rangeEnd, boxes)
    }
  } else {
    collectNodeLineBoxes(scrollElement, originTop, rangeStart, rangeEnd, boxes)
  }

  return normalizeBoxes(boxes)
}

export interface CancellablePaginationJob<T> {
  readonly generation: number
  readonly promise: Promise<T | null>
  cancel(): void
}

/**
 * Generation-guarded cancellable pagination scheduler.
 * Superseding jobs immediately cancel stale computations before they commit.
 */
export class PaginationScheduler {
  private generation = 0
  private activeCancel: (() => void) | null = null

  get currentGeneration(): number {
    return this.generation
  }

  cancel(): void {
    this.generation += 1
    const stop = this.activeCancel
    this.activeCancel = null
    stop?.()
  }

  schedule<T>(
    run: (isCancelled: () => boolean, generation: number) => T | Promise<T>,
  ): CancellablePaginationJob<T> {
    this.cancel()
    const generation = this.generation
    let cancelled = false
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    let frame: number | null = null
    let settle!: (value: T | null) => void

    const finish = (value: T | null) => {
      if (settled) return
      settled = true
      settle(value)
    }

    const cancel = () => {
      cancelled = true
      if (timer !== null) { clearTimeout(timer); timer = null }
      if (frame !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(frame)
        frame = null
      }
      finish(null)
    }
    this.activeCancel = cancel

    const isCancelled = () => cancelled || this.generation !== generation

    const promise = new Promise<T | null>((resolve) => {
      settle = resolve
      const execute = async () => {
        if (isCancelled()) {
          finish(null)
          return
        }
        try {
          const result = await run(isCancelled, generation)
          finish(isCancelled() ? null : result)
        } catch {
          finish(null)
        } finally {
          if (this.activeCancel === cancel) this.activeCancel = null
        }
      }
      if (typeof requestAnimationFrame === 'function') {
        frame = requestAnimationFrame(() => {
          frame = null
          void execute()
        })
      } else {
        timer = setTimeout(() => {
          timer = null
          void execute()
        }, 0)
      }
    })

    return { generation, promise, cancel }
  }
}
