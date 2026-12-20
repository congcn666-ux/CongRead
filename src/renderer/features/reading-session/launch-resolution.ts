import type { AnnotationRecord } from '../../../shared/ipc/contracts'
import { createEpubLocator, createPdfLocator, type EpubLocator, type Locator, type PdfLocator } from '../../../shared/locator'
import type { BookContent } from '../../../shared/models'
import type { SearchHit } from '../../../shared/search'
import { foldAscii } from '../../../shared/text'
import type { AnnotationPanelTarget } from '../annotations/AnnotationPanel'
import type { ReaderLaunchTarget } from '../../stores/app-store'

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

  if (bookContent.epub) {
    const defaultLocator = createEpubLocator(bookContent.epub.chapters[0]?.rootCfi ?? 'epubcfi(/6/2!/4)', 0)
    const savedLocator = bookContent.book.progress.locator?.format === 'epub'
      ? bookContent.book.progress.locator
      : defaultLocator
    let initialLocator = savedLocator
    let searchHit: { spineIndex: number; keyword: string } | undefined

    if (target && target.bookId === bookContent.book.id) {
      const epubTarget = target.locator.format === 'epub' ? target.locator : null
      const validSpine = epubTarget !== null && epubTarget.spineIndex < bookContent.epub.chapters.length
      const orphaned = target.sourceId.startsWith('orphan:')

      if (target.field === 'body' && validSpine && epubTarget) {
        initialLocator = epubTarget
        searchHit = { spineIndex: epubTarget.spineIndex, keyword: target.matchedText }
      } else if (target.field === 'chapter' && validSpine && epubTarget) {
        initialLocator = epubTarget
      } else if (target.field === 'bookmark') {
        panel = 'bookmarks'
        if (!orphaned && validSpine && epubTarget) initialLocator = epubTarget
        else notice = '该书签对应的原文位置已失效，已为你打开书签列表。'
      } else if (target.field === 'note') {
        panel = 'annotations'
        annotationTarget = { offset: 0, matchedText: target.matchedText, orphaned: orphaned || !validSpine }
        if (!orphaned && validSpine && epubTarget) initialLocator = epubTarget
      }
    }

    return {
      anchor,
      epub: {
        locator: initialLocator,
        percentage: bookContent.book.progress.percentage,
        launch: { locator: initialLocator, searchHit },
      },
      pdf: null,
      readingPercentage: bookContent.book.progress.percentage,
      panel,
      annotationTarget,
      notice,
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
    }
  }

  if (target && target.bookId === bookContent.book.id) {
    const offset = target.locator.format === 'txt' ? target.locator.offset : -1
    const inRange = Number.isSafeInteger(offset) && offset >= 0 && offset <= bookContent.text.length
    const orphaned = target.sourceId.startsWith('orphan:')

    if (target.field === 'body') {
      const end = offset + target.matchLength
      if (inRange && end <= bookContent.text.length &&
        foldAscii(bookContent.text.slice(offset, end)) === foldAscii(target.matchedText)) {
        anchor = offset
      } else {
        notice = '该搜索结果对应的正文位置已失效，已为你打开书籍。'
      }
    } else if (target.field === 'chapter') {
      if (inRange) anchor = offset
      else notice = '该搜索结果对应的章节位置已失效，已为你打开书籍。'
    } else if (target.field === 'bookmark') {
      panel = 'bookmarks'
      if (orphaned || !inRange) {
        notice = '该书签对应的原文位置已失效，已为你打开书签列表。'
      } else {
        anchor = offset
      }
    } else if (target.field === 'note') {
      panel = 'annotations'
      annotationTarget = {
        offset: inRange ? offset : 0,
        matchedText: target.matchedText,
        orphaned: orphaned || !inRange,
      }
      if (!orphaned && inRange) anchor = offset
    }
  }

  const readingPercentage = anchor === bookContent.book.progress.anchorOffset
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
