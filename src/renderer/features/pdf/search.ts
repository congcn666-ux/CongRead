import type { PdfLocator } from '../../../shared/locator'
import { buildPdfProgressLocator } from './locator'
import type { PdfDocumentTextIndex } from './text-layer'

export const DEFAULT_PDF_SEARCH_MAX_HITS = 500

export interface PdfSearchSnippet {
  readonly before: string
  readonly match: string
  readonly after: string
}

export interface PdfSearchHit {
  readonly id: string
  readonly pageIndex: number
  readonly matchOffset: number
  readonly matchLength: number
  readonly snippet: PdfSearchSnippet
  readonly locator: PdfLocator
}

export interface PdfSearchResult {
  readonly query: string
  readonly total: number
  readonly hits: readonly PdfSearchHit[]
  readonly truncated: boolean
}

export function foldPdfSearchText(text: string): string {
  return text.replace(/[A-Z]/g, (letter) => letter.toLowerCase())
}

function isLowSurrogate(text: string, index: number): boolean {
  const code = text.charCodeAt(index)
  return code >= 0xdc00 && code <= 0xdfff
}

function buildSnippet(text: string, start: number, end: number): PdfSearchSnippet {
  let from = Math.max(0, start - 24)
  let to = Math.min(text.length, end + 80)
  if (from > 0 && isLowSurrogate(text, from)) from += 1
  if (to < text.length && isLowSurrogate(text, to)) to -= 1
  const clean = (part: string) => part.replace(/\s+/g, ' ')
  return {
    before: (from > 0 ? '…' : '') + clean(text.slice(from, start)),
    match: clean(text.slice(start, end)),
    after: clean(text.slice(end, to)) + (to < text.length ? '…' : ''),
  }
}

export function searchPdfDocumentText(
  index: PdfDocumentTextIndex,
  rawQuery: string,
  options: { readonly maxHits?: number } = {},
): PdfSearchResult {
  const query = rawQuery.trim()
  if (!query || index.isScanned) {
    return { query, total: 0, hits: [], truncated: false }
  }

  const maxHits = options.maxHits !== undefined && options.maxHits > 0
    ? Math.floor(options.maxHits)
    : DEFAULT_PDF_SEARCH_MAX_HITS
  const needle = foldPdfSearchText(query)
  const step = Math.max(1, needle.length)
  const hits: PdfSearchHit[] = []
  let total = 0
  let truncated = false

  for (const page of index.pages) {
    if (!page.hasText || !page.text) continue
    const folded = foldPdfSearchText(page.text)
    let from = 0
    while (from <= folded.length - needle.length) {
      const idx = folded.indexOf(needle, from)
      if (idx < 0) break
      total += 1
      if (hits.length < maxHits) {
        const end = idx + query.length
        const exact = page.text.slice(idx, end)
        hits.push({
          id: `pdf-hit-${page.pageIndex}-${idx}`,
          pageIndex: page.pageIndex,
          matchOffset: idx,
          matchLength: query.length,
          snippet: buildSnippet(page.text, idx, end),
          locator: buildPdfProgressLocator(page.pageIndex, {
            pageText: page.text,
            quote: exact,
          }),
        })
      } else {
        truncated = true
      }
      from = idx + step
    }
  }

  return { query, total, hits, truncated }
}
