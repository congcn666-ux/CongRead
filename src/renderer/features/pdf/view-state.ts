import { clampPdfScale, MAX_PDF_SCALE, MIN_PDF_SCALE } from './renderer'

export type PdfZoomMode = 'fit-width' | 'custom'
export type PdfDisplayMode = 'single' | 'continuous'

export const PDF_ZOOM_PRESETS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3] as const
const PDF_ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3, 4, 5] as const

export const PDF_DEFAULT_PAGE_WIDTH = 612
export const PDF_DEFAULT_PAGE_HEIGHT = 792
export const PDF_PAGE_GAP = 16
export const PDF_VIEWPORT_HORIZONTAL_PADDING = 32

export interface PdfPageSize {
  readonly width: number
  readonly height: number
}

export interface PdfContinuousLayout {
  readonly pageCount: number
  readonly tops: readonly number[]
  readonly heights: readonly number[]
  readonly widths: readonly number[]
  readonly totalHeight: number
}

export function clampPdfPageIndex(pageIndex: number, pageCount: number): number {
  if (!Number.isSafeInteger(pageCount) || pageCount <= 0) return 0
  if (!Number.isFinite(pageIndex)) return 0
  return Math.min(pageCount - 1, Math.max(0, Math.floor(pageIndex)))
}

/** Parses a 1-based user page number string into a 0-based pageIndex, or null if invalid/out of range. */
export function parsePdfPageInput(raw: string, pageCount: number): number | null {
  if (!Number.isSafeInteger(pageCount) || pageCount <= 0) return null
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const oneBased = Number(trimmed)
  if (!Number.isSafeInteger(oneBased) || oneBased < 1 || oneBased > pageCount) return null
  return oneBased - 1
}

export function computeFitWidthScale(
  containerWidth: number,
  pageWidth: number,
  horizontalPadding = PDF_VIEWPORT_HORIZONTAL_PADDING,
): number {
  if (!Number.isFinite(containerWidth) || !Number.isFinite(pageWidth) || pageWidth <= 0) return 1
  const available = containerWidth - Math.max(0, horizontalPadding)
  if (available <= 0) return MIN_PDF_SCALE
  return clampPdfScale(available / pageWidth)
}

export function resolveEffectivePdfScale(
  zoomMode: PdfZoomMode,
  customScale: number,
  containerWidth: number,
  pageWidth: number,
  horizontalPadding = PDF_VIEWPORT_HORIZONTAL_PADDING,
): number {
  if (zoomMode === 'fit-width') {
    return computeFitWidthScale(containerWidth, pageWidth, horizontalPadding)
  }
  return clampPdfScale(customScale)
}

export function stepPdfZoom(currentScale: number, direction: 'in' | 'out'): number {
  const safe = clampPdfScale(currentScale)
  const epsilon = 0.005
  if (direction === 'in') {
    const next = PDF_ZOOM_STEPS.find(step => step > safe + epsilon)
    return next ?? MAX_PDF_SCALE
  }
  for (let i = PDF_ZOOM_STEPS.length - 1; i >= 0; i -= 1) {
    if (PDF_ZOOM_STEPS[i]! < safe - epsilon) return PDF_ZOOM_STEPS[i]!
  }
  return MIN_PDF_SCALE
}

export function formatPdfZoomPercent(scale: number): string {
  return `${Math.round(clampPdfScale(scale) * 100)}%`
}

export function computeContinuousPageLayout(
  pageCount: number,
  scale: number,
  measuredSizes: ReadonlyMap<number, PdfPageSize>,
  defaultSize: PdfPageSize = { width: PDF_DEFAULT_PAGE_WIDTH, height: PDF_DEFAULT_PAGE_HEIGHT },
  gap = PDF_PAGE_GAP,
  verticalPadding = PDF_PAGE_GAP,
): PdfContinuousLayout {
  if (!Number.isSafeInteger(pageCount) || pageCount <= 0) {
    return { pageCount: 0, tops: [], heights: [], widths: [], totalHeight: 0 }
  }
  const safeScale = clampPdfScale(scale)
  const safeGap = Math.max(0, gap)
  const safePadding = Math.max(0, verticalPadding)
  const tops = new Array<number>(pageCount)
  const heights = new Array<number>(pageCount)
  const widths = new Array<number>(pageCount)

  let cursor = safePadding
  for (let i = 0; i < pageCount; i += 1) {
    const base = measuredSizes.get(i) ?? defaultSize
    const width = Math.max(1, Math.round(base.width * safeScale))
    const height = Math.max(1, Math.round(base.height * safeScale))
    tops[i] = cursor
    widths[i] = width
    heights[i] = height
    cursor += height + (i < pageCount - 1 ? safeGap : safePadding)
  }

  return { pageCount, tops, heights, widths, totalHeight: cursor }
}

export function findVisibleContinuousPages(
  layout: PdfContinuousLayout,
  scrollTop: number,
  viewportHeight: number,
): { readonly visiblePages: number[]; readonly currentPageIndex: number } {
  const { pageCount, tops, heights } = layout
  if (pageCount <= 0) return { visiblePages: [], currentPageIndex: 0 }
  const top = Math.max(0, Number.isFinite(scrollTop) ? scrollTop : 0)
  const viewHeight = Math.max(1, Number.isFinite(viewportHeight) ? viewportHeight : 1)
  const bottom = top + viewHeight

  // Binary search for the first page whose bottom exceeds scrollTop.
  let low = 0
  let high = pageCount - 1
  let first = pageCount - 1
  while (low <= high) {
    const mid = (low + high) >>> 1
    const pageBottom = tops[mid]! + heights[mid]!
    if (pageBottom > top) {
      first = mid
      high = mid - 1
    } else {
      low = mid + 1
    }
  }

  const visiblePages: number[] = []
  let bestPage = first
  let bestOverlap = -1
  let bestCenterDistance = Number.POSITIVE_INFINITY
  const viewportCenter = top + viewHeight / 2

  for (let i = first; i < pageCount; i += 1) {
    const pageTop = tops[i]!
    const pageBottom = pageTop + heights[i]!
    if (pageTop >= bottom && visiblePages.length > 0) break
    visiblePages.push(i)
    const overlap = Math.max(0, Math.min(pageBottom, bottom) - Math.max(pageTop, top))
    const pageCenter = pageTop + heights[i]! / 2
    const centerDistance = Math.abs(pageCenter - viewportCenter)
    if (overlap > bestOverlap || (overlap === bestOverlap && centerDistance < bestCenterDistance)) {
      bestOverlap = overlap
      bestCenterDistance = centerDistance
      bestPage = i
    }
  }

  if (visiblePages.length === 0) {
    return { visiblePages: [first], currentPageIndex: first }
  }
  return { visiblePages, currentPageIndex: bestPage }
}

export function getContinuousPageTop(
  layout: PdfContinuousLayout,
  pageIndex: number,
  topPadding = PDF_PAGE_GAP,
): number {
  if (layout.pageCount <= 0) return 0
  const clamped = clampPdfPageIndex(pageIndex, layout.pageCount)
  return Math.max(0, layout.tops[clamped]! - Math.max(0, topPadding))
}
