import type { AnnotationRecord } from '../../../shared/ipc/contracts'
import {
  createEpubLocator,
  createPdfLocator,
  relocateTextQuote,
  type EpubLocator,
  type Locator,
  type PdfLocator,
  type TextQuote,
} from '../../../shared/locator'
import type { BookContent } from '../../../shared/models'
import type { SearchHit } from '../../../shared/search'
import { foldAscii } from '../../../shared/text'
import type { AnnotationPanelTarget } from '../annotations/AnnotationPanel'
import type { ReaderLaunchTarget } from '../../stores/app-store'

export type ResumeMismatchReason =
  | 'offset-out-of-range'
  | 'quote-mismatch'
  | 'spine-out-of-range'
  | 'cfi-not-found'
  | 'page-out-of-range'

export interface ResumeMismatch {
  readonly format: 'txt' | 'epub' | 'pdf'
  readonly reason: ResumeMismatchReason
  readonly savedPercentage: number
  readonly savedSummary: string
  readonly savedQuote?: string
}

export function createResumeMismatch(
  format: 'txt' | 'epub' | 'pdf',
  reason: ResumeMismatchReason,
  savedPercentage: number,
  details: { readonly spineIndex?: number; readonly pageIndex?: number; readonly quote?: string } = {},
): ResumeMismatch {
  const safePct = Number.isFinite(savedPercentage) ? Math.min(100, Math.max(0, Math.round(savedPercentage))) : 0
  let savedSummary: string
  if (format === 'pdf' && details.pageIndex !== undefined && Number.isSafeInteger(details.pageIndex) && details.pageIndex >= 0) {
    savedSummary = `原记录：第 ${details.pageIndex + 1} 页（约 ${safePct}%）`
  } else if (format === 'epub' && details.spineIndex !== undefined && Number.isSafeInteger(details.spineIndex) && details.spineIndex >= 0) {
    savedSummary = `原记录：第 ${details.spineIndex + 1} 节（约 ${safePct}%）`
  } else {
    savedSummary = `原记录：约 ${safePct}%`
  }
  const trimmedQuote = details.quote?.replace(/\s+/gu, ' ').trim()
  return {
    format,
    reason,
    savedPercentage: Number.isFinite(savedPercentage) ? savedPercentage : 0,
    savedSummary,
    ...(trimmedQuote ? { savedQuote: trimmedQuote.slice(0, 60) } : {}),
  }
}

function matchesTxtQuoteAt(text: string, offset: number, quote: TextQuote): boolean {
  if (offset < 0 || offset > text.length) return false
  if (!text.startsWith(quote.exact, offset)) return false
  if (quote.prefix && !text.endsWith(quote.prefix, offset)) return false
  if (quote.suffix && !text.startsWith(quote.suffix, offset + quote.exact.length)) return false
  return true
}

export interface ResolvedEpubLaunch {
  readonly locator: EpubLocator
  readonly searchHit?: { readonly spineIndex: number; readonly keyword: string }
}

export interface ResolvedReaderLaunchState {
  readonly anchor: number
  readonly epub: {
    readonly locator: EpubLocator
    readonly percentage: number
    readonly launch: ResolvedEpubLaunch
  } | null
  readonly pdf: {
    readonly locator: PdfLocator
    readonly percentage: number
  } | null
  readonly readingPercentage: number
  readonly panel: 'bookmarks' | 'annotations' | null
  readonly annotationTarget: AnnotationPanelTarget | null
  readonly notice: string | null
  readonly resumeMismatch: ResumeMismatch | null
}

export type VerifiedReaderSearchHit =
  | { readonly kind: 'mismatch' }
  | { readonly kind: 'epub'; readonly spineIndex: number; readonly percentage: number }
  | { readonly kind: 'txt'; readonly offset: number }

export function resolveReaderLaunchState(
  bookContent: BookContent,
  target: ReaderLaunchTarget | null,
): ResolvedReaderLaunchState {
  let anchor = bookContent.book.progress.anchorOffset
  let panel: 'bookmarks' | 'annotations' | null = null
  let annotationTarget: AnnotationPanelTarget | null = null
  let notice: string | null = null
  let resumeMismatch: ResumeMismatch | null = null

  if (bookContent.epub) {
    const defaultLocator = createEpubLocator(bookContent.epub.chapters[0]?.rootCfi ?? 'epubcfi(/6/2!/4)', 0)
    const savedLocator = bookContent.book.progress.locator?.format === 'epub'
      ? bookContent.book.progress.locator
      : defaultLocator
    const savedSpineValid = savedLocator.spineIndex >= 0 && savedLocator.spineIndex < bookContent.epub.chapters.length
    let initialLocator = savedSpineValid ? savedLocator : defaultLocator
    let searchHit: { spineIndex: number; keyword: string } | undefined
    let overriddenByTarget = false

    if (target && target.bookId === bookContent.book.id) {
      const epubTarget = target.locator.format === 'epub' ? target.locator : null
      const validSpine = epubTarget !== null && epubTarget.spineIndex < bookContent.epub.chapters.length
      const orphaned = target.sourceId.startsWith('orphan:')

      if (target.field === 'body' && validSpine && epubTarget) {
        initialLocator = epubTarget
        searchHit = { spineIndex: epubTarget.spineIndex, keyword: target.matchedText }
        overriddenByTarget = true
      } else if (target.field === 'chapter' && validSpine && epubTarget) {
        initialLocator = epubTarget
        overriddenByTarget = true
      } else if (target.field === 'bookmark') {
        panel = 'bookmarks'
        if (!orphaned && validSpine && epubTarget) {
          initialLocator = epubTarget
          overriddenByTarget = true
        } else notice = '该书签对应的原文位置已失效，已为你打开书签列表。'
      } else if (target.field === 'note') {
        panel = 'annotations'
        annotationTarget = { offset: 0, matchedText: target.matchedText, orphaned: orphaned || !validSpine }
        if (!orphaned && validSpine && epubTarget) {
          initialLocator = epubTarget
          overriddenByTarget = true
        }
      }
    }

    if (!overriddenByTarget && !savedSpineValid && bookContent.epub.chapters.length > 0) {
      resumeMismatch = createResumeMismatch('epub', 'spine-out-of-range', bookContent.book.progress.percentage, {
        spineIndex: savedLocator.spineIndex,
        quote: savedLocator.quote?.exact,
      })
    }

    return {
      anchor,
      epub: {
        locator: initialLocator,
        percentage: resumeMismatch ? 0 : bookContent.book.progress.percentage,
        launch: { locator: initialLocator, searchHit },
      },
      pdf: null,
      readingPercentage: resumeMismatch ? 0 : bookContent.book.progress.percentage,
      panel,
      annotationTarget,
      notice,
      resumeMismatch,
    }
  }

  if (bookContent.pdf) {
    const savedPdf = bookContent.book.progress.locator?.format === 'pdf'
      ? bookContent.book.progress.locator
      : createPdfLocator(0)
    const targetPdf = target && target.bookId === bookContent.book.id && target.locator.format === 'pdf'
      ? target.locator
      : savedPdf

    return {
      anchor,
      epub: null,
      pdf: {
        locator: targetPdf,
        percentage: bookContent.book.progress.percentage,
      },
      readingPercentage: bookContent.book.progress.percentage,
      panel: null,
      annotationTarget: null,
      notice: null,
      resumeMismatch: null,
    }
  }

  let overriddenByTarget = false
  if (target && target.bookId === bookContent.book.id) {
    const offset = target.locator.format === 'txt' ? target.locator.offset : -1
    const inRange = Number.isSafeInteger(offset) && offset >= 0 && offset <= bookContent.text.length
    const orphaned = target.sourceId.startsWith('orphan:')

    if (target.field === 'body') {
      const end = offset + target.matchLength
      if (inRange && end <= bookContent.text.length &&
        foldAscii(bookContent.text.slice(offset, end)) === foldAscii(target.matchedText)) {
        anchor = offset
        overriddenByTarget = true
      } else {
        notice = '该搜索结果对应的正文位置已失效，已为你打开书籍。'
      }
    } else if (target.field === 'chapter') {
      if (inRange) {
        anchor = offset
        overriddenByTarget = true
      } else notice = '该搜索结果对应的章节位置已失效，已为你打开书籍。'
    } else if (target.field === 'bookmark') {
      panel = 'bookmarks'
      if (orphaned || !inRange) {
        notice = '该书签对应的原文位置已失效，已为你打开书签列表。'
      } else {
        anchor = offset
        overriddenByTarget = true
      }
    } else if (target.field === 'note') {
      panel = 'annotations'
      annotationTarget = {
        offset: inRange ? offset : 0,
        matchedText: target.matchedText,
        orphaned: orphaned || !inRange,
      }
      if (!orphaned && inRange) {
        anchor = offset
        overriddenByTarget = true
      }
    }
  }

  if (!overriddenByTarget) {
    const savedLocator = bookContent.book.progress.locator?.format === 'txt' ? bookContent.book.progress.locator : null
    const savedQuote = savedLocator?.quote
    const outOfRange = !Number.isSafeInteger(anchor) || anchor < 0 || anchor > bookContent.text.length
    if (outOfRange) {
      const relocated = savedQuote ? relocateTextQuote(bookContent.text, savedQuote, 2) : null
      if (relocated?.status === 'found') {
        anchor = relocated.offset
      } else {
        anchor = 0
        resumeMismatch = createResumeMismatch('txt', 'offset-out-of-range', bookContent.book.progress.percentage, {
          quote: savedQuote?.exact,
        })
      }
    } else if (savedQuote && !matchesTxtQuoteAt(bookContent.text, anchor, savedQuote)) {
      const relocated = relocateTextQuote(bookContent.text, savedQuote, 2)
      if (relocated.status === 'found') {
        anchor = relocated.offset
      } else {
        anchor = 0
        resumeMismatch = createResumeMismatch('txt', 'quote-mismatch', bookContent.book.progress.percentage, {
          quote: savedQuote.exact,
        })
      }
    }
  }

  const readingPercentage = resumeMismatch
    ? 0
    : anchor === bookContent.book.progress.anchorOffset
      ? bookContent.book.progress.percentage
      : Math.round(anchor / Math.max(1, bookContent.text.length) * 1000) / 10

  return {
    anchor,
    epub: null,
    pdf: null,
    readingPercentage,
    panel,
    annotationTarget,
    notice,
    resumeMismatch,
  }
}

export function verifyReaderSearchHit(
  content: BookContent,
  hit: SearchHit,
  freshHash: string,
  expectedBookId: string,
  expectedContentHash: string,
  keyword: string,
): VerifiedReaderSearchHit {
  if (freshHash !== expectedContentHash || hit.bookId !== expectedBookId || hit.field !== 'body' ||
    hit.matchLength !== keyword.length) {
    return { kind: 'mismatch' }
  }
  if (content.epub) {
    if (hit.locator.format !== 'epub' || hit.locator.spineIndex >= content.epub.chapters.length) {
      return { kind: 'mismatch' }
    }
    const chapter = content.epub.chapters[hit.locator.spineIndex]!
    if (!foldAscii(chapter.visibleText).includes(foldAscii(keyword))) {
      return { kind: 'mismatch' }
    }
    const total = Math.max(1, content.epub.chapters.length)
    return {
      kind: 'epub',
      spineIndex: hit.locator.spineIndex,
      percentage: Math.round((hit.locator.spineIndex / total) * 10_000) / 100,
    }
  }
  if (hit.locator.format !== 'txt') return { kind: 'mismatch' }
  const offset = hit.locator.offset
  const end = offset + hit.matchLength
  if (!Number.isSafeInteger(offset) || offset < 0 || end > content.text.length) {
    return { kind: 'mismatch' }
  }
  if (foldAscii(content.text.slice(offset, end)) !== foldAscii(keyword)) {
    return { kind: 'mismatch' }
  }
  return { kind: 'txt', offset }
}

export function resolveEpubAnnotationLocator(content: BookContent, record: AnnotationRecord): Locator | null {
  if (!content.epub || record.orphaned || record.bookId !== content.book.id || record.start.format !== 'epub') {
    return null
  }
  return record.start.spineIndex < content.epub.chapters.length ? record.start : null
}

export function resolvePdfAnnotationLocator(
  content: BookContent,
  record: AnnotationRecord,
  pageCount: number,
): Locator | null {
  if (!content.pdf || record.orphaned || record.bookId !== content.book.id || record.start.format !== 'pdf') {
    return null
  }
  return pageCount <= 0 || record.start.pageIndex < pageCount ? record.start : null
}

export function resolveTxtBookmarkOffset(content: BookContent, record: AnnotationRecord): number | null {
  if (record.orphaned || record.bookId !== content.book.id || record.start.format !== 'txt' ||
    record.start.offset > content.text.length) {
    return null
  }
  if (record.start.quote && !content.text.startsWith(record.start.quote.exact, record.start.offset)) {
    return null
  }
  return record.start.offset
}
