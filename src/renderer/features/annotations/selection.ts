import { createEpubLocator, createTxtLocator, type Locator } from '../../../shared/locator'
import type { BookContent, TextBlock } from '../../../shared/models'
import { MAX_TEXT_SNIPPET_LENGTH } from '../../../shared/validation'
import { buildEpubCfiForDomPoint } from '../epub/EpubReflowView'
import { buildPdfSelectionLocator } from '../pdf/locator'
import { readPdfTextSelection } from '../pdf/text-layer'

export interface AnnotationSelection {
  bookId: string
  contentHash: string
  start: Locator
  end: Locator
  quote: string
}

function captureEpubSelection(
  article: HTMLElement,
  content: BookContent,
  selection: Selection,
): AnnotationSelection | 'too-long' | null {
  const { book, epub } = content
  if (!epub) return null
  const range = selection.getRangeAt(0)
  const startEl = (range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement)
    ?.closest<HTMLElement>('.congread-epub-content[data-spine-index]')
  const endEl = (range.endContainer instanceof Element ? range.endContainer : range.endContainer.parentElement)
    ?.closest<HTMLElement>('.congread-epub-content[data-spine-index]')
  if (!startEl || !endEl || !article.contains(startEl) || !article.contains(endEl)) return null
  const startSpine = Number(startEl.dataset.spineIndex)
  const endSpine = Number(endEl.dataset.spineIndex)
  if (!Number.isSafeInteger(startSpine) || !Number.isSafeInteger(endSpine) || endSpine < startSpine) return null
  const quote = range.toString()
  if (!quote.trim() || /[\0\uD800-\uDFFF]/u.test(quote)) return null
  if (quote.length > MAX_TEXT_SNIPPET_LENGTH) return 'too-long'
  const startCfi = buildEpubCfiForDomPoint(startEl, startSpine, range.startContainer, range.startOffset)
  const endCfi = buildEpubCfiForDomPoint(endEl, endSpine, range.endContainer, range.endOffset)
  if (!startCfi || !endCfi) return null
  return {
    bookId: book.id,
    contentHash: book.contentHash,
    quote,
    start: createEpubLocator(startCfi, startSpine, { exact: quote }),
    end: createEpubLocator(endCfi, endSpine),
  }
}

function sourceOffset(article: HTMLElement, blocks: readonly TextBlock[], node: Node, offset: number): number | null {
  if (node === article) {
    const next = article.children.item(offset)
    const row = next ?? article.lastElementChild
    if (!row) return null
    return sourceOffset(article, blocks, row, next ? 0 : row.childNodes.length)
  }
  const element = node instanceof Element ? node : node.parentElement
  const row = element?.closest<HTMLElement>('.text-block[data-index]')
  if (!row || row.parentElement !== article) return null
  const block = blocks[Number(row.dataset.index)]
  if (!block || block.text !== row.textContent) return null
  const prefix = article.ownerDocument.createRange()
  prefix.selectNodeContents(row)
  prefix.setEnd(node, offset)
  return block.startOffset + prefix.toString().length
}

export function capturePdfAnnotationSelection(
  pdfRoot: HTMLElement,
  content: BookContent,
  selection = pdfRoot.ownerDocument.getSelection(),
): AnnotationSelection | 'too-long' | null {
  const { book, pdf } = content
  if (!pdf || !selection || !pdfRoot.isConnected ||
    pdfRoot.dataset.bookId !== book.id || pdfRoot.dataset.contentHash !== book.contentHash) return null
  const snapshot = readPdfTextSelection(selection, pdfRoot)
  if (!snapshot) return null
  const quote = snapshot.text
  if (!quote.trim() || /[\0\uD800-\uDFFF]/u.test(quote)) return null
  if (quote.length > MAX_TEXT_SNIPPET_LENGTH) return 'too-long'
  const pageLayer = pdfRoot.querySelector<HTMLElement>(`[data-pdf-text-page="${snapshot.pageIndex}"]`)
  const pageText = pageLayer?.textContent ?? quote
  const { start, end } = buildPdfSelectionLocator(snapshot, pageText)
  return {
    bookId: book.id,
    contentHash: book.contentHash,
    quote,
    start,
    end,
  }
}

/** A DOM range spans only mounted rows. Persist offsets in the complete canonical TXT or EPUB CFI. */
export function captureAnnotationSelection(article: HTMLElement, content: BookContent, blocks: readonly TextBlock[],
  selection = article.ownerDocument.getSelection()): AnnotationSelection | 'too-long' | null {
  const { book, text } = content
  if (!selection || selection.rangeCount !== 1 || selection.isCollapsed || !article.isConnected ||
    article.dataset.bookId !== book.id || article.dataset.contentHash !== book.contentHash) return null
  if (content.epub) return captureEpubSelection(article, content, selection)
  const range = selection.getRangeAt(0)
  if (selection.anchorNode !== range.startContainer || selection.anchorOffset !== range.startOffset) return null
  const from = sourceOffset(article, blocks, range.startContainer, range.startOffset)
  const to = sourceOffset(article, blocks, range.endContainer, range.endOffset)
  if (from === null || to === null || to <= from || to > text.length) return null
  if (to - from > MAX_TEXT_SNIPPET_LENGTH) return 'too-long'
  const quote = text.slice(from, to)
  if (!quote.trim() || /[\uD800-\uDFFF]/u.test(quote) || range.toString() !== quote) return null
  const prefix = text.slice(Math.max(0, from - 16), from).replace(/^[\uDC00-\uDFFF]/u, '')
  const suffix = text.slice(to, to + 16).replace(/[\uD800-\uDBFF]$/u, '')
  return { bookId: book.id, contentHash: book.contentHash, quote,
    start: createTxtLocator(from, text.length, { exact: quote, prefix, suffix }),
    end: createTxtLocator(to, text.length) }
}
