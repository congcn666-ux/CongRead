import { createPdfLocator, type PdfLocator } from '../../../shared/locator'
import { PdfError, pdfError } from '../../../shared/pdf/inspection'
import type {
  PdfDocumentLike,
  PdfPageLike,
  PdfTextContentLike,
  PdfTextItemLike,
  PdfViewportLike,
} from './renderer'

export interface PdfTextRun {
  readonly index: number
  readonly text: string
  readonly startOffset: number
  readonly endOffset: number
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
  readonly fontSize: number
  readonly angleDeg: number
  readonly normX: number
  readonly normY: number
  readonly normWidth: number
  readonly normHeight: number
  readonly hasEOL: boolean
}

export interface PdfPageTextExtraction {
  readonly pageIndex: number
  readonly text: string
  readonly hasText: boolean
  readonly characterCount: number
  readonly runs: readonly PdfTextRun[]
}

export interface PdfPageTextIndexEntry {
  readonly pageIndex: number
  readonly text: string
  readonly hasText: boolean
  readonly locator: PdfLocator
}

export interface PdfDocumentTextIndex {
  readonly pageCount: number
  readonly pages: readonly PdfPageTextIndexEntry[]
  readonly textPageCount: number
  readonly totalCharacters: number
  readonly isScanned: boolean
  readonly ocrSupported: false
}

export interface IndexPdfDocumentTextOptions {
  readonly signal?: AbortSignal
  readonly onProgress?: (completedPages: number, totalPages: number) => void
  readonly cleanupEachPage?: boolean
  readonly preservePages?: ReadonlySet<number>
}

export interface PdfTextSelectionSnapshot {
  readonly pageIndex: number
  readonly text: string
  readonly startRunIndex: number
  readonly endRunIndex: number
  readonly normX: number
  readonly normY: number
  readonly normWidth: number
  readonly normHeight: number
}

function isTextItem(item: PdfTextItemLike | { readonly type: string }): item is PdfTextItemLike {
  return typeof (item as PdfTextItemLike).str === 'string'
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(1, Math.max(0, Math.round(value * 10_000) / 10_000))
}

function sanitizeTextFragment(raw: string): string {
  return raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
}

function multiplyTransform(
  m1: readonly number[],
  m2: readonly number[],
): [number, number, number, number, number, number] {
  const a1 = m1[0] ?? 1, b1 = m1[1] ?? 0, c1 = m1[2] ?? 0, d1 = m1[3] ?? 1, e1 = m1[4] ?? 0, f1 = m1[5] ?? 0
  const a2 = m2[0] ?? 1, b2 = m2[1] ?? 0, c2 = m2[2] ?? 0, d2 = m2[3] ?? 1, e2 = m2[4] ?? 0, f2 = m2[5] ?? 0
  return [
    a1 * a2 + c1 * b2,
    b1 * a2 + d1 * b2,
    a1 * c2 + c1 * d2,
    b1 * c2 + d1 * d2,
    a1 * e2 + c1 * f2 + e1,
    b1 * e2 + d1 * f2 + f1,
  ]
}

export function buildPdfPageText(
  pageIndex: number,
  content: PdfTextContentLike | null | undefined,
  viewport: PdfViewportLike,
): PdfPageTextExtraction {
  const items = content?.items ?? []
  const vpWidth = Number.isFinite(viewport.width) && viewport.width > 0 ? viewport.width : 1
  const vpHeight = Number.isFinite(viewport.height) && viewport.height > 0 ? viewport.height : 1
  const vpScale = Number.isFinite(viewport.scale) && viewport.scale > 0 ? viewport.scale : 1
  const vpTransform = viewport.transform && viewport.transform.length >= 6
    ? viewport.transform
    : [vpScale, 0, 0, -vpScale, 0, vpHeight]

  const runs: PdfTextRun[] = []
  let combined = ''

  for (const rawItem of items) {
    if (!isTextItem(rawItem)) continue
    const str = sanitizeTextFragment(rawItem.str)
    const hasEOL = Boolean(rawItem.hasEOL)
    if (str.length === 0) {
      if (hasEOL && combined.length > 0 && !combined.endsWith('\n')) combined += '\n'
      continue
    }

    const startOffset = combined.length
    combined += str
    const endOffset = combined.length
    if (hasEOL && !combined.endsWith('\n')) combined += '\n'

    const itemTransform = rawItem.transform && rawItem.transform.length >= 6
      ? rawItem.transform
      : [12, 0, 0, 12, 0, 0]
    const tx = multiplyTransform(vpTransform, itemTransform)
    const fontSize = Math.max(
      4,
      Math.hypot(tx[2], tx[3]) || Math.hypot(tx[0], tx[1]) || ((rawItem.height ?? 12) * vpScale),
    )
    const angleRad = Math.atan2(tx[1], tx[0])
    const angleDeg = Math.round(((angleRad * 180) / Math.PI) * 100) / 100
    const ascent = fontSize * 0.85
    const left = Math.round((tx[4] + Math.sin(angleRad) * ascent) * 100) / 100
    const top = Math.round((tx[5] - Math.cos(angleRad) * ascent) * 100) / 100
    const measuredWidth = typeof rawItem.width === 'number' && Number.isFinite(rawItem.width) && rawItem.width > 0
      ? rawItem.width * vpScale
      : Math.max(fontSize * 0.5, str.length * fontSize * 0.55)
    const width = Math.max(1, Math.round(measuredWidth * 100) / 100)
    const height = Math.max(1, Math.round(fontSize * 1.15 * 100) / 100)

    runs.push({
      index: runs.length,
      text: str,
      startOffset,
      endOffset,
      left,
      top,
      width,
      height,
      fontSize: Math.round(fontSize * 100) / 100,
      angleDeg,
      normX: clamp01(left / vpWidth),
      normY: clamp01(top / vpHeight),
      normWidth: clamp01(width / vpWidth),
      normHeight: clamp01(height / vpHeight),
      hasEOL,
    })
  }

  const text = combined.replace(/\r\n?/g, '\n').trimEnd()
  const nonWhitespaceCount = text.replace(/\s+/g, '').length

  return {
    pageIndex,
    text,
    hasText: nonWhitespaceCount > 0,
    characterCount: nonWhitespaceCount,
    runs,
  }
}

export async function extractPdfPageText<V extends PdfViewportLike>(
  page: PdfPageLike<V>,
  pageIndex: number,
  scale = 1,
): Promise<PdfPageTextExtraction> {
  try {
    const viewport = page.getViewport({ scale })
    if (typeof page.getTextContent !== 'function') {
      return buildPdfPageText(pageIndex, null, viewport)
    }
    const content = await page.getTextContent()
    return buildPdfPageText(pageIndex, content, viewport)
  } catch (error) {
    throw pdfError(error)
  }
}

/**
 * Extracts per-page searchable text across the whole PDF document.
 * Marks documents with zero extractable characters as scanned without offering OCR.
 */
export async function indexPdfDocumentText<V extends PdfViewportLike>(
  doc: PdfDocumentLike<V>,
  options: IndexPdfDocumentTextOptions = {},
): Promise<PdfDocumentTextIndex> {
  if (!Number.isSafeInteger(doc.numPages) || doc.numPages < 1) {
    throw new PdfError('INVALID_CONTENT')
  }
  const { signal, onProgress, cleanupEachPage = true, preservePages } = options
  const pages: PdfPageTextIndexEntry[] = []
  let textPageCount = 0
  let totalCharacters = 0

  try {
    for (let pageIndex = 0; pageIndex < doc.numPages; pageIndex += 1) {
      if (signal?.aborted) throw new PdfError('CANCELLED')
      const page = await doc.getPage(pageIndex + 1)
      const shouldCleanup = cleanupEachPage && !preservePages?.has(pageIndex)
      let extracted: PdfPageTextExtraction | undefined
      try {
        if (signal?.aborted) throw new PdfError('CANCELLED')
        extracted = await extractPdfPageText(page, pageIndex, 1)
        if (signal?.aborted) throw new PdfError('CANCELLED')
      } finally {
        if (shouldCleanup) {
          try { page.cleanup?.(true) } catch (error) {
            if (extracted) throw error
          }
        }
      }
      if (extracted.hasText) {
        textPageCount += 1
        totalCharacters += extracted.characterCount
      }
      pages.push({
        pageIndex,
        text: extracted.text,
        hasText: extracted.hasText,
        locator: createPdfLocator(pageIndex),
      })
      onProgress?.(pageIndex + 1, doc.numPages)
    }
  } catch (error) {
    if (signal?.aborted) throw new PdfError('CANCELLED')
    throw pdfError(error)
  }

  return {
    pageCount: doc.numPages,
    pages,
    textPageCount,
    totalCharacters,
    isScanned: textPageCount === 0,
    ocrSupported: false,
  }
}

function findEnclosingRun(node: Node | null, container: HTMLElement): HTMLElement | null {
  let current: Node | null = node
  while (current && current !== container) {
    if (current instanceof HTMLElement && current.hasAttribute('data-pdf-run-index')) {
      return current
    }
    current = current.parentNode
  }
  return null
}

/** Reads the current DOM Selection if it lies inside a rendered PDF text layer. */
export function readPdfTextSelection(
  selection: Selection | null,
  container: HTMLElement | null,
): PdfTextSelectionSnapshot | null {
  if (!selection || !container || selection.isCollapsed || selection.rangeCount === 0) return null
  const text = selection.toString().trim()
  if (!text) return null

  const range = selection.getRangeAt(0)
  if (!container.contains(range.startContainer) || !container.contains(range.endContainer)) return null

  const startEl = findEnclosingRun(range.startContainer, container)
  const endEl = findEnclosingRun(range.endContainer, container)
  if (!startEl || !endEl) return null

  const pageEl = startEl.closest<HTMLElement>('[data-pdf-text-page]')
  const endPageEl = endEl.closest<HTMLElement>('[data-pdf-text-page]')
  if (!pageEl || pageEl !== endPageEl) return null

  const pageIndex = Number.parseInt(pageEl.getAttribute('data-pdf-text-page') ?? '', 10)
  const startRunIndex = Number.parseInt(startEl.getAttribute('data-pdf-run-index') ?? '', 10)
  const endRunIndex = Number.parseInt(endEl.getAttribute('data-pdf-run-index') ?? '', 10)
  if (!Number.isSafeInteger(pageIndex) || !Number.isSafeInteger(startRunIndex) || !Number.isSafeInteger(endRunIndex)) {
    return null
  }

  const pageRect = pageEl.getBoundingClientRect()
  const rangeRect = typeof range.getBoundingClientRect === 'function' ? range.getBoundingClientRect() : null
  let normX = Number.parseFloat(startEl.getAttribute('data-norm-x') ?? '0')
  let normY = Number.parseFloat(startEl.getAttribute('data-norm-y') ?? '0')
  let normWidth = Number.parseFloat(startEl.getAttribute('data-norm-w') ?? '0')
  let normHeight = Number.parseFloat(startEl.getAttribute('data-norm-h') ?? '0')

  if (rangeRect && pageRect.width > 0 && pageRect.height > 0 && (rangeRect.width > 0 || rangeRect.height > 0)) {
    normX = clamp01((rangeRect.left - pageRect.left) / pageRect.width)
    normY = clamp01((rangeRect.top - pageRect.top) / pageRect.height)
    normWidth = clamp01(rangeRect.width / pageRect.width)
    normHeight = clamp01(rangeRect.height / pageRect.height)
  }

  return {
    pageIndex,
    text,
    startRunIndex: Math.min(startRunIndex, endRunIndex),
    endRunIndex: Math.max(startRunIndex, endRunIndex),
    normX: clamp01(normX),
    normY: clamp01(normY),
    normWidth: clamp01(normWidth),
    normHeight: clamp01(normHeight),
  }
}
