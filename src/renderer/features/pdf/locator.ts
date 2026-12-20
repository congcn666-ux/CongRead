import { createPdfLocator, type PdfLocator, type TextQuote } from '../../../shared/locator'
import type { PdfTextSelectionSnapshot } from './text-layer'
import { clampPdfPageIndex, PDF_PAGE_GAP, type PdfContinuousLayout } from './view-state'

export const MAX_PDF_QUOTE_EXACT = 200
export const MAX_PDF_QUOTE_CONTEXT = 64
export const MAX_PDF_PAGE_TEXT_SAMPLES = 24
export const MAX_PDF_PAGE_TEXT_SAMPLE_CHARS = 256
const DEFAULT_PROGRESS_QUOTE_LENGTH = 64

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(1, Math.max(0, Math.round(value * 10_000) / 10_000))
}

function normalizeSnippet(raw: string, maxLength: number): string {
  return raw.replace(/\s+/g, ' ').trim().slice(0, maxLength).replace(/[\ud800-\udbff]$/, '').trim()
}

export function updateBoundedPageTextSample(
  cache: Map<number, string>,
  pageIndex: number,
  rawText: string,
  maxEntries = MAX_PDF_PAGE_TEXT_SAMPLES,
  maxChars = MAX_PDF_PAGE_TEXT_SAMPLE_CHARS,
): boolean {
  const excerpt = normalizeSnippet(rawText, maxChars)
  const previous = cache.get(pageIndex)
  if (previous === excerpt) {
    if (previous !== undefined) {
      cache.delete(pageIndex)
      cache.set(pageIndex, previous)
    }
    return false
  }
  cache.delete(pageIndex)
  cache.set(pageIndex, excerpt)
  while (cache.size > maxEntries) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
  return true
}

export function buildPdfQuoteFromText(
  pageText: string,
  selection?: string | { readonly startOffset: number; readonly endOffset: number },
): TextQuote | undefined {
  const normalizedPage = pageText.replace(/\s+/g, ' ').trim()
  if (!normalizedPage) return undefined

  if (typeof selection === 'string') {
    const exact = normalizeSnippet(selection, MAX_PDF_QUOTE_EXACT)
    if (!exact) return undefined
    const index = normalizedPage.indexOf(exact)
    if (index < 0) return { exact }
    const prefix = normalizedPage.slice(Math.max(0, index - MAX_PDF_QUOTE_CONTEXT), index).trimStart()
    const suffix = normalizedPage.slice(index + exact.length, index + exact.length + MAX_PDF_QUOTE_CONTEXT).trimEnd()
    return {
      exact,
      ...(prefix ? { prefix } : {}),
      ...(suffix ? { suffix } : {}),
    }
  }

  if (selection && typeof selection === 'object') {
    const start = Math.max(0, Math.min(pageText.length, Math.floor(selection.startOffset)))
    const end = Math.max(start, Math.min(pageText.length, Math.floor(selection.endOffset)))
    const exact = normalizeSnippet(pageText.slice(start, end), MAX_PDF_QUOTE_EXACT)
    if (!exact) return undefined
    const prefix = normalizeSnippet(pageText.slice(Math.max(0, start - MAX_PDF_QUOTE_CONTEXT), start), MAX_PDF_QUOTE_CONTEXT)
    const suffix = normalizeSnippet(pageText.slice(end, Math.min(pageText.length, end + MAX_PDF_QUOTE_CONTEXT)), MAX_PDF_QUOTE_CONTEXT)
    return {
      exact,
      ...(prefix ? { prefix } : {}),
      ...(suffix ? { suffix } : {}),
    }
  }

  const exact = normalizeSnippet(normalizedPage, DEFAULT_PROGRESS_QUOTE_LENGTH)
  return exact ? { exact } : undefined
}

export function buildPdfProgressLocator(
  pageIndex: number,
  options: {
    readonly x?: number
    readonly y?: number
    readonly quote?: TextQuote | string | null
    readonly pageText?: string
  } = {},
): PdfLocator {
  const safePageIndex = Number.isSafeInteger(pageIndex) && pageIndex >= 0 ? pageIndex : 0
  const coordinates: { x?: number; y?: number } = {}
  if (options.x !== undefined && Number.isFinite(options.x)) coordinates.x = clamp01(options.x)
  if (options.y !== undefined && Number.isFinite(options.y)) coordinates.y = clamp01(options.y)

  let quote: TextQuote | undefined
  if (options.quote && typeof options.quote === 'object' && typeof options.quote.exact === 'string') {
    const exact = normalizeSnippet(options.quote.exact, MAX_PDF_QUOTE_EXACT)
    if (exact) {
      const prefix = options.quote.prefix === undefined ? undefined : normalizeSnippet(options.quote.prefix, MAX_PDF_QUOTE_CONTEXT)
      const suffix = options.quote.suffix === undefined ? undefined : normalizeSnippet(options.quote.suffix, MAX_PDF_QUOTE_CONTEXT)
      quote = { exact, ...(prefix ? { prefix } : {}), ...(suffix ? { suffix } : {}) }
    }
  } else if (typeof options.quote === 'string') {
    quote = options.pageText
      ? buildPdfQuoteFromText(options.pageText, options.quote)
      : buildPdfQuoteFromText(options.quote)
  } else if (options.pageText) {
    quote = buildPdfQuoteFromText(options.pageText)
  }

  return createPdfLocator(safePageIndex, coordinates, quote)
}

export function buildPdfSelectionLocator(
  selection: PdfTextSelectionSnapshot,
  pageText?: string,
): { readonly start: PdfLocator; readonly end: PdfLocator } {
  const quote = pageText
    ? buildPdfQuoteFromText(pageText, selection.text)
    : buildPdfQuoteFromText(selection.text)
  const start = createPdfLocator(
    selection.pageIndex,
    { x: clamp01(selection.normX), y: clamp01(selection.normY) },
    quote,
  )
  const end = createPdfLocator(
    selection.pageIndex,
    {
      x: clamp01(selection.normX + selection.normWidth),
      y: clamp01(selection.normY + selection.normHeight),
    },
  )
  return { start, end }
}

export function calculatePdfReadingPercentage(
  pageIndex: number,
  pageCount: number,
  normalizedY = 0,
): number {
  if (!Number.isSafeInteger(pageCount) || pageCount <= 0) return 0
  const clampedPage = clampPdfPageIndex(pageIndex, pageCount)
  const clampedY = clamp01(normalizedY)
  if (pageCount === 1) {
    return Math.round(clampedY * 10_000) / 100
  }
  const progress = (clampedPage + clampedY) / pageCount
  return Math.min(100, Math.max(0, Math.round(progress * 10_000) / 100))
}

export function computeContinuousScrollTopForLocator(
  layout: PdfContinuousLayout,
  locator: PdfLocator,
  topPadding = PDF_PAGE_GAP,
): number {
  if (layout.pageCount <= 0) return 0
  const pageIndex = clampPdfPageIndex(locator.pageIndex, layout.pageCount)
  const baseTop = layout.tops[pageIndex]!
  const pageHeight = layout.heights[pageIndex]!
  const offsetY = locator.y !== undefined && Number.isFinite(locator.y)
    ? Math.round(clamp01(locator.y) * pageHeight)
    : 0
  if (offsetY > 0) return Math.max(0, baseTop + offsetY)
  return Math.max(0, baseTop - Math.max(0, topPadding))
}

export function extractNormalizedYFromScroll(
  layout: PdfContinuousLayout,
  pageIndex: number,
  scrollTop: number,
): number {
  if (layout.pageCount <= 0) return 0
  const clampedPage = clampPdfPageIndex(pageIndex, layout.pageCount)
  const pageTop = layout.tops[clampedPage]!
  const pageHeight = Math.max(1, layout.heights[clampedPage]!)
  const delta = Math.max(0, (Number.isFinite(scrollTop) ? scrollTop : 0) - pageTop)
  return clamp01(delta / pageHeight)
}

export function relocatePdfLocator(
  locator: PdfLocator,
  pageCount: number,
  pageText?: string,
): { readonly locator: PdfLocator; readonly clamped: boolean; readonly quoteMatched: boolean | null } {
  const safeCount = Number.isSafeInteger(pageCount) && pageCount > 0 ? pageCount : 1
  const targetPage = clampPdfPageIndex(locator.pageIndex, safeCount)
  const clamped = targetPage !== locator.pageIndex
  const normalizedLocator = createPdfLocator(
    targetPage,
    {
      ...(locator.x === undefined ? {} : { x: clamp01(locator.x) }),
      ...(locator.y === undefined ? {} : { y: clamp01(locator.y) }),
    },
    locator.quote,
  )
  let quoteMatched: boolean | null = null
  if (locator.quote && pageText !== undefined) {
    const normalizedPage = pageText.replace(/\s+/g, ' ')
    quoteMatched = normalizedPage.includes(locator.quote.exact)
  }
  return { locator: normalizedLocator, clamped, quoteMatched }
}
