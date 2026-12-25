import { elementScroll, useVirtualizer } from '@tanstack/react-virtual'
import { SelectionToolbar } from '../features/annotations/SelectionToolbar'
import { AnnotationPanel, type AnnotationPanelTarget } from '../features/annotations/AnnotationPanel'
import { markOffset, useReaderMarks } from '../features/annotations/useReaderMarks'
import { memo, useImperativeHandle, type Ref, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type CSSProperties } from 'react'
import { useShallow } from 'zustand/shallow'
import type { ChapterItem } from '../../shared/chapters/contracts'
import type { AnnotationRecord } from '../../shared/ipc/contracts'
import { createTxtLocator, createPdfLocator, type EpubLocator, type Locator, type PdfLocator } from '../../shared/locator'
import type { BookContent, Result, SourceEncoding } from '../../shared/models'
import type { EncodingSwitchResult } from '../../shared/encoding'
import { MAX_FONT_SIZE, MIN_FONT_SIZE, clampFontSize, resolveEffectiveReadingMode } from '../../shared/models'
import { hasBookPreferencesOverride, resolveEffectiveReaderPreferences } from '../../shared/reader-preferences'
import { findBlockIndexForOffset, splitTextIntoBlocks } from '../../shared/text'
import { ErrorBanner } from '../components/ErrorBanner'
import { ThemeButton } from '../components/ThemeDialog'
import { BookmarkButton } from '../features/bookmarks/BookmarkButton'
import { BookmarkPanel } from '../features/bookmarks/BookmarkPanel'
import { ChapterPanel } from '../features/chapters/ChapterPanel'
import { EpubChapterPanel } from '../features/epub/EpubChapterPanel'
import { EpubReflowView, type EpubReflowHandle } from '../features/epub/EpubReflowView'
import { findPageIndexForTop, type ReaderViewHandle, useReflowPagination } from '../features/pagination'
import { PdfBookView } from '../features/pdf/PdfBookView'
import { PdfChapterPanel } from '../features/pdf/PdfChapterPanel'
import { PdfSearchPanel } from '../features/pdf/PdfSearchPanel'
import type { PdfReaderViewHandle, PdfSearchHighlight } from '../features/pdf/PdfReaderView'
import type { PdfDocumentLike } from '../features/pdf/renderer'
import type { PdfDocumentTextIndex } from '../features/pdf/text-layer'
import type { PdfSummary } from '../../shared/pdf/inspection'
import { calculatePdfReadingPercentage } from '../features/pdf/locator'
import { initialDisplay, readerDisplay } from '../features/reading-mode/reader-display'
import { useReadingActivity } from '../features/reading-stats/useReadingActivity'
import { moveReadingView, readerCommandFor } from '../features/shortcuts/reader-commands'
import { ShortcutDialog } from '../features/shortcuts/ShortcutDialog'
import { BookSearchPanel } from '../features/search/BookSearchPanel'
import { localizeMessage, useLocale, useTr } from '../i18n'
import { useReaderSearchHighlights } from '../features/search/useReaderSearchHighlights'
import { TypographyPanel } from '../features/typography/TypographyPanel'
import { resolveTypographyDraft, type TypographyDraft } from '../features/typography/typography-draft'
import type { CaptureSearchNavigation } from '../features/search/useBookSearch'
import type { ChapterPositionSource } from '../features/chapters/useCurrentChapter'
import {
  createResumeMismatch,
  resolveEpubAnnotationLocator,
  resolvePdfAnnotationLocator,
  resolveReaderLaunchState,
  resolveTxtBookmarkOffset,
  verifyReaderSearchHit,
  type ResolvedEpubLaunch,
  type ResumeMismatch,
} from '../features/reading-session/launch-resolution'
import {
  buildProgressUpdateInput,
  ReaderProgressController,
} from '../features/reading-session/progress-controller'
import { setCloseFlush } from '../services/close-coordinator'
import { useAppStore } from '../stores/app-store'

function quoteFontFamily(fontFamily: string): string {
  const escaped = fontFamily.replace(/["\\\u0000-\u001f\u007f]/g, (character) => '\\' + character.charCodeAt(0).toString(16) + ' ')
  return '"' + escaped + '"'
}

// Find the first line whose glyphs are at least half visible. A Range and the
// source blocks both count UTF-16 units, including spaces and surrogate pairs.
function visibleLineOffset(scroll: HTMLElement, index: number): number | null {
  const text = scroll.querySelector(`[data-index="${index}"]`)?.firstChild
  if (!(text instanceof Text)) return null
  const range = document.createRange()
  if (!range.getBoundingClientRect) return 0
  const top = scroll.getBoundingClientRect().top
  let low = 0, high = text.length
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    range.setStart(text, mid)
    range.setEnd(text, mid + 1)
    const rect = range.getBoundingClientRect()
    if (rect.top + rect.height / 2 < top) low = mid + 1
    else high = mid
  }
  return low
}

export const ReaderPage = memo(function ReaderPage({ onOpenTheme, ref }: { onOpenTheme(): void; ref?: Ref<ReaderViewHandle> }) {
  const locale = useLocale()
  const tr = useTr()
  const {
    selectedBookId,
    themeMode,
    language,
    fontFamily,
    fontSize,
    lineHeight,
    paragraphSpacing,
    contentWidth,
    textAlign,
    readingMode,
    savingReadingMode,
    bookPreferences,
    error,
    setFontSize,
    saveTypography,
    setReadingMode,
    loadBookPreferences,
    saveBookPreferences,
    returnToLibrary,
    updateBook,
    setError,
    readerReturn,
  } = useAppStore(useShallow((state) => ({
    selectedBookId: state.selectedBookId,
    readerReturn: state.readerReturn,
    themeMode: state.themeMode,
    language: state.language,
    fontFamily: state.fontFamily,
    fontSize: state.fontSize,
    lineHeight: state.lineHeight,
    paragraphSpacing: state.paragraphSpacing,
    contentWidth: state.contentWidth,
    textAlign: state.textAlign,
    readingMode: state.readingMode,
    savingReadingMode: state.savingReadingMode,
    bookPreferences: state.bookPreferences,
    error: state.error,
    setFontSize: state.setFontSize,
    saveTypography: state.saveTypography,
    setReadingMode: state.setReadingMode,
    loadBookPreferences: state.loadBookPreferences,
    saveBookPreferences: state.saveBookPreferences,
    returnToLibrary: state.returnToLibrary,
    updateBook: state.updateBook,
    setError: state.setError,
  })))
  const [content, setContent] = useState<BookContent | null>(null)
  const contentRef = useRef<BookContent | null>(null)
  contentRef.current = content
  const epubViewRef = useRef<EpubReflowHandle>(null)
  const pdfViewRef = useRef<PdfReaderViewHandle>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const pendingEpubLocatorRef = useRef<EpubLocator | null>(null)
  const pendingEpubPercentageRef = useRef(0)
  const pendingPdfLocatorRef = useRef<PdfLocator | null>(null)
  const pendingPdfPercentageRef = useRef(0)
  const initialPdfLocatorRef = useRef<PdfLocator | undefined>(undefined)
  const initialEpubLaunchRef = useRef<ResolvedEpubLaunch | null>(null)
  const [activeEpubSpine, setActiveEpubSpine] = useState(0)
  const [activePdfPage, setActivePdfPage] = useState(0)
  const [pdfSummary, setPdfSummary] = useState<PdfSummary | null>(null)
  const [pdfDocument, setPdfDocument] = useState<PdfDocumentLike<any> | null>(null)
  const [pdfSearchHighlight, setPdfSearchHighlight] = useState<PdfSearchHighlight | null>(null)
  const [pdfTextIndex, setPdfTextIndex] = useState<{ readonly key: string; readonly index: PdfDocumentTextIndex } | null>(null)
  const [encodingRevision, setEncodingRevision] = useState(0)
  const [loading, setLoading] = useState(true)
  const [openError, setOpenError] = useState<{ code: string; message: string } | null>(null)
  const [readingPercentage, setReadingPercentage] = useState(0)
  const [resumeMismatch, setResumeMismatch] = useState<ResumeMismatch | null>(null)
  const [resumeBannerVisible, setResumeBannerVisible] = useState(false)
  const [{ immersive, fullscreen }, dispatchDisplay] = useReducer(readerDisplay, initialDisplay)
  useEffect(() => window.congRead.onFullscreenChanged(fullscreen => {
    dispatchDisplay({ type: 'windowFullscreen', fullscreen })
  }), [])
  const immersiveTrigger = useRef<HTMLButtonElement>(null)
  const restoreToolbarFocus = useRef(false)
  useLayoutEffect(() => {
    if (restoreToolbarFocus.current) {
      immersiveTrigger.current?.focus({ preventScroll: true })
      restoreToolbarFocus.current = false
    }
  }, [immersive])
  const [panel, setPanel] = useState<'chapters' | 'search' | 'bookmarks' | 'annotations' | 'typography' | null>(null)
  const [searchCanReturn, setSearchCanReturn] = useState(false)
  const searchOriginRef = useRef<Locator | null>(null)
  const openedBookFocusRef = useRef<string | null>(null)
  const [annotationTarget, setAnnotationTarget] = useState<AnnotationPanelTarget | null>(null)
  const annotationTrigger = useRef<HTMLButtonElement>(null)
  const [bookmarkRefresh, setBookmarkRefresh] = useState(0)
  const [typographyScope, setTypographyScope] = useState<'global' | 'book'>('global')
  const [typographyDraft, setTypographyDraft] = useState<TypographyDraft>({})
  const [typographyPreview, setTypographyPreview] = useState(true)
  const chaptersOpen = panel === 'chapters', searchOpen = panel === 'search', bookmarksOpen = panel === 'bookmarks'
  const globalTypography = { fontFamily, fontSize, lineHeight, paragraphSpacing, contentWidth, textAlign }
  const currentBookOverride = selectedBookId ? (bookPreferences[selectedBookId] ?? null) : null
  const hasBookOverride = hasBookPreferencesOverride(currentBookOverride)
  const effectivePreferences = resolveEffectiveReaderPreferences(
    { ...globalTypography, themeMode, readingMode, language },
    currentBookOverride,
  )
  const effectiveTypography = {
    fontFamily: effectivePreferences.fontFamily,
    fontSize: effectivePreferences.fontSize,
    lineHeight: effectivePreferences.lineHeight,
    paragraphSpacing: effectivePreferences.paragraphSpacing,
    contentWidth: effectivePreferences.contentWidth,
    textAlign: effectivePreferences.textAlign,
  }
  const panelSavedTypography = typographyScope === 'book' ? effectiveTypography : globalTypography
  const panelReadingMode = typographyScope === 'book' ? effectivePreferences.readingMode : readingMode
  const typographyForm = panel === 'typography' ? resolveTypographyDraft(panelSavedTypography, typographyDraft) : null
  const typography = typographyForm && typographyPreview
    ? (typographyScope === 'book'
      ? { ...effectiveTypography, ...typographyForm.changes }
      : {
          ...resolveEffectiveReaderPreferences(
            { ...globalTypography, ...typographyForm.changes, themeMode, readingMode, language },
            currentBookOverride,
          ),
        })
    : effectiveTypography
  const searchSessionRef = useRef(0)
  const searchTriggerRef = useRef<HTMLButtonElement>(null)
  const chapterTriggerRef = useRef<HTMLButtonElement>(null)
  const bookmarkTriggerRef = useRef<HTMLButtonElement>(null)
  const typographyTriggerRef = useRef<HTMLButtonElement>(null)
  const shortcuts = useRef<HTMLDialogElement>(null)
  const scrollElementRef = useRef<HTMLDivElement>(null)
  const initialAnchorRef = useRef(0)
  const pendingAnchorRef = useRef(0)
  const scrollRevisionRef = useRef(0)
  const progressCallbacksRef = useRef({ updateBook, setError })
  progressCallbacksRef.current = { updateBook, setError }
  const progressControllerRef = useRef<ReaderProgressController | null>(null)
  if (!progressControllerRef.current) {
    progressControllerRef.current = new ReaderProgressController({
      persist: (input) => window.congRead.updateProgress(input),
      onSaved: (book) => progressCallbacksRef.current.updateBook(book),
      onError: (message) => progressCallbacksRef.current.setError(message),
    })
  }
  const progressController = progressControllerRef.current
  progressController.setActiveBook(selectedBookId)
  const activateResumeMismatch = useCallback((mismatch: ResumeMismatch) => {
    progressController.setProgressHeld(true)
    setResumeMismatch(mismatch)
    setResumeBannerVisible(true)
  }, [progressController])
  const releaseResumeMismatch = useCallback(() => {
    progressController.setProgressHeld(false)
    setResumeMismatch(null)
    setResumeBannerVisible(false)
  }, [progressController])
  const exactAnchorRef = useRef(false)
  const programmaticTopRef = useRef(0)
  const reflowRevisionRef = useRef<number | null>(null)
  const pendingLineRef = useRef<number | null>(null)
  const positionFrameRef = useRef<number | null>(null)
  const contentHashRef = useRef<string | null>(null)
  const chapterPositionListeners = useRef(new Set<() => void>())
  const publishChapterPosition = useCallback(() => {
    for (const listener of chapterPositionListeners.current) listener()
  }, [])
  const chapterPositionSource = useMemo<ChapterPositionSource>(() => ({
    getSnapshot: () => {
      const loadedBookId = progressController.getLoadedBookId()
      return loadedBookId && progressController.isCurrentBookLoaded(loadedBookId) && contentHashRef.current
        ? { bookId: loadedBookId, contentHash: contentHashRef.current, offset: pendingAnchorRef.current,
          session: progressController.getSessionRevision(), scrollRevision: scrollRevisionRef.current } : null
    },
    isCurrent: (position) => progressController.isCurrentBookLoaded(position.bookId) &&
      contentHashRef.current === position.contentHash &&
      progressController.isCurrentSession(position.bookId, position.session) &&
      scrollRevisionRef.current === position.scrollRevision && pendingAnchorRef.current === position.offset,
    subscribe: (listener) => {
      chapterPositionListeners.current.add(listener)
      return () => { chapterPositionListeners.current.delete(listener) }
    },
  }), [progressController])

  const blocks = useMemo(() => splitTextIntoBlocks(content?.text ?? ''), [content?.text])
  const virtualizer = useVirtualizer({
    count: blocks.length,
    getScrollElement: () => scrollElementRef.current,
    estimateSize: () => typography.fontSize * 4.5,
    overscan: 8,
    getItemKey: (index) => blocks[index]?.id ?? index,
    scrollToFn: (offset, options, instance) => {
      elementScroll(offset, options, instance)
      programmaticTopRef.current = scrollElementRef.current?.scrollTop ?? 0
    },
  })
  const visibleContent = !loading && content?.book.id === selectedBookId ? content : null
  const effectiveReadingMode = visibleContent ? resolveEffectiveReadingMode(visibleContent.book.format, effectivePreferences.readingMode) : 'scroll'
  const isPaged = effectiveReadingMode === 'paged'
  const layoutAnchor = useRef<{ content: BookContent; locator: Locator; revision: number; generation?: number } | null>(null)
  const pagination = useReflowPagination({
    onReflow(generation) {
      if (!visibleContent) return
      const previous = layoutAnchor.current
      const locator = previous?.content === visibleContent && previous.revision === scrollRevisionRef.current
        ? previous.locator
        : visibleContent.epub ? pendingEpubLocatorRef.current : createTxtLocator(pendingAnchorRef.current, visibleContent.text.length)
      if (!locator) return
      if (positionFrameRef.current !== null) cancelAnimationFrame(positionFrameRef.current)
      layoutAnchor.current = { content: visibleContent, locator, revision: scrollRevisionRef.current, generation }
    },
    enabled: isPaged,
    bookKey: visibleContent ? `${visibleContent.book.id}:${visibleContent.book.contentHash}` : null,
    isEpub: Boolean(visibleContent?.epub),
    scrollRef: scrollElementRef,
    typography,
    contentVersion: encodingRevision + (visibleContent ? 1 : 0),
  })
  const { recordInteraction, recordPosition, resetReadingPosition, endReadingActivity } =
    useReadingActivity(visibleContent?.book.id ?? null, pendingAnchorRef)
  const virtualItems = visibleContent ? virtualizer.getVirtualItems() : []
  const marks = useReaderMarks(scrollElementRef, visibleContent, blocks, virtualItems)
  const { stop: stopSearchHighlights, publish: publishSearchHighlights, schedule: scheduleSearchHighlights } =
    useReaderSearchHighlights(scrollElementRef, searchOpen ? visibleContent : null, blocks)
  useLayoutEffect(scheduleSearchHighlights, [
    typography.fontFamily, typography.fontSize, typography.lineHeight, typography.paragraphSpacing,
    typography.contentWidth, typography.textAlign, virtualItems, scheduleSearchHighlights,
  ])

  const saveProgress = useCallback((pdfTarget?: PdfLocator) => {
    if (!selectedBookId) return Promise.resolve()
    return progressController.flush(selectedBookId, () => buildProgressUpdateInput(selectedBookId, contentRef.current, {
      txtAnchor: pendingAnchorRef.current,
      epubLocator: pendingEpubLocatorRef.current,
      epubPercentage: pendingEpubPercentageRef.current,
      // React 尚未提交跳转时，视图句柄仍返回上一页。
      pdfLocator: pdfViewRef.current?.getCurrentLocator() ?? pendingPdfLocatorRef.current,
      pdfPercentage: pendingPdfPercentageRef.current,
      pdfOverride: pdfTarget,
    }))
  }, [progressController, selectedBookId])

  const scheduleSave = useCallback(() => {
    progressController.scheduleSave(() => saveProgress())
  }, [progressController, saveProgress])

  useEffect(() => {
    let active = true
    if (!selectedBookId) return
    const { isEncodingSwitch } = progressController.beginLoad()
    ++scrollRevisionRef.current
    contentHashRef.current = null
    publishChapterPosition()
    exactAnchorRef.current = false
    reflowRevisionRef.current = null
    pendingLineRef.current = null
    setContent(null)
    setOpenError(null)
    setAnnotationTarget(null)
    setResumeMismatch(null)
    setResumeBannerVisible(false)
    setPdfSummary(null)
    setPdfDocument(null)
    setPdfSearchHighlight(null)
    setPdfTextIndex(null)
    if (!isEncodingSwitch) setPanel(null)
    setLoading(true)

    const applyLoaded = (bookContent: BookContent, target: ReturnType<ReturnType<typeof useAppStore.getState>['consumePreloadedBook']>['target']) => {
      const resolved = resolveReaderLaunchState(bookContent, target)
      if (resolved.epub) {
        pendingEpubLocatorRef.current = resolved.epub.locator
        pendingEpubPercentageRef.current = resolved.epub.percentage
        initialEpubLaunchRef.current = resolved.epub.launch
        setActiveEpubSpine(resolved.epub.locator.spineIndex)
        pendingPdfLocatorRef.current = null
        pendingPdfPercentageRef.current = 0
        initialPdfLocatorRef.current = undefined
      } else if (resolved.pdf) {
        pendingEpubLocatorRef.current = null
        pendingEpubPercentageRef.current = 0
        initialEpubLaunchRef.current = null
        pendingPdfLocatorRef.current = resolved.pdf.locator
        pendingPdfPercentageRef.current = resolved.pdf.percentage
        initialPdfLocatorRef.current = resolved.pdf.locator
        setActivePdfPage(resolved.pdf.locator.pageIndex)
      } else {
        pendingEpubLocatorRef.current = null
        pendingEpubPercentageRef.current = 0
        initialEpubLaunchRef.current = null
        pendingPdfLocatorRef.current = null
        pendingPdfPercentageRef.current = 0
        initialPdfLocatorRef.current = undefined
      }

      initialAnchorRef.current = resolved.anchor
      pendingAnchorRef.current = resolved.anchor
      progressController.markLoaded(selectedBookId)
      contentHashRef.current = bookContent.book.contentHash
      publishChapterPosition()
      setReadingPercentage(resolved.readingPercentage)
      setAnnotationTarget(resolved.annotationTarget)
      if (resolved.resumeMismatch) activateResumeMismatch(resolved.resumeMismatch)
      if (resolved.panel) setPanel(resolved.panel)
      if (resolved.notice) setError(resolved.notice)
      setContent(bookContent)
      setLoading(false)
    }

    const preloaded = isEncodingSwitch ? { content: null, target: null } : useAppStore.getState().consumePreloadedBook(selectedBookId)
    if (preloaded.content) {
      if (typeof window.congRead.getBookPreferences === 'function') {
        void loadBookPreferences(selectedBookId).then(() => {
          if (active) applyLoaded(preloaded.content!, preloaded.target)
        })
      } else {
        applyLoaded(preloaded.content, preloaded.target)
      }
    } else {
      void Promise.all([
        window.congRead.readBook(selectedBookId),
        loadBookPreferences(selectedBookId),
      ]).then(([result]) => {
        if (!active) return
        if (!result.ok) {
          setOpenError(result.error)
          setError(result.error.message)
          setLoading(false)
          return
        }
        applyLoaded(result.value, preloaded.target)
      })
    }
    return () => {
      active = false
      progressController.endLoadEffect()
      contentHashRef.current = null
      publishChapterPosition()
      if (positionFrameRef.current !== null) cancelAnimationFrame(positionFrameRef.current)
    }
  }, [selectedBookId, encodingRevision, progressController, setError, publishChapterPosition, activateResumeMismatch, loadBookPreferences])

  // Keep a UTF-16 anchor until real input. Scroll events emitted by virtualizer
  // measurement/corrections must not turn an indented chapter into its line start.
  const positionAt = useCallback((anchor: number, revision: number, onStable?: () => void) => {
    const bookId = selectedBookId
    const session = progressController.getSessionRevision()
    const index = findBlockIndexForOffset(blocks, anchor)
    const block = blocks[index]
    pendingLineRef.current = null
    exactAnchorRef.current = true
    virtualizer.scrollToIndex(index, { align: 'start' })
    programmaticTopRef.current = scrollElementRef.current?.scrollTop ?? 0
    let attempts = 0
    let previousTop: number | null = null
    const refine = () => {
      if (!progressController.isCurrentSession(bookId, session) || scrollRevisionRef.current !== revision || !exactAnchorRef.current) return
      const scroll = scrollElementRef.current
      const paragraph = scroll?.querySelector<HTMLParagraphElement>(`[data-index="${index}"]`)
      let stable = false
      if (scroll && paragraph && block) {
        const text = paragraph.firstChild
        const range = document.createRange()
        const offset = Math.min(block.text.length, Math.max(0, anchor - block.startOffset))
        if (text) { range.setStart(text, offset); range.setEnd(text, Math.min(block.text.length, offset + 1)) }
        const paragraphRect = paragraph.getBoundingClientRect()
        const rect = offset > 0 && text && typeof range.getBoundingClientRect === 'function'
          ? range.getBoundingClientRect()
          : paragraphRect
        const delta = rect.top - scroll.getBoundingClientRect().top
        // A zero-sized DOM is used in component tests; never manufacture geometry.
        if (index === blocks.length - 1 && anchor === block.endOffset) {
          scroll.scrollTop = Math.max(0, scroll.scrollHeight - scroll.clientHeight)
        } else if (rect.height > 0 && Math.abs(delta) > 1) scroll.scrollTop += delta
        programmaticTopRef.current = scroll.scrollTop
        stable = previousTop !== null && Math.abs(scroll.scrollTop - previousTop) < 1 && attempts >= 2
        previousTop = scroll.scrollTop
      } else {
        virtualizer.scrollToIndex(index, { align: 'start' })
        programmaticTopRef.current = scrollElementRef.current?.scrollTop ?? 0
      }
      if (!stable && ++attempts < 12) positionFrameRef.current = requestAnimationFrame(refine)
      else {
        reflowRevisionRef.current = null
        onStable?.()
      }
    }
    if (positionFrameRef.current !== null) cancelAnimationFrame(positionFrameRef.current)
    positionFrameRef.current = requestAnimationFrame(refine)
  }, [blocks, progressController, selectedBookId, virtualizer])

  useEffect(() => {
    if (!content?.epub || content.book.id !== selectedBookId) return
    const launch = initialEpubLaunchRef.current
    if (!launch) return
    const revision = scrollRevisionRef.current
    const frame = requestAnimationFrame(() => {
      if (scrollRevisionRef.current !== revision || progressController.getActiveBookId() !== content.book.id) return
      if (launch.searchHit) {
        epubViewRef.current?.scrollToSearchHit(launch.searchHit.spineIndex, launch.searchHit.keyword)
      } else if (launch.locator && (
        launch.locator.spineIndex > 0 ||
        launch.locator.cfi !== (content.epub?.chapters[0]?.rootCfi ?? 'epubcfi(/6/2!/4)') ||
        Boolean(launch.locator.quote)
      )) {
        const moved = epubViewRef.current?.scrollToLocator(launch.locator)
        if (moved === false) {
          activateResumeMismatch(createResumeMismatch(
            'epub',
            launch.locator.quote?.exact ? 'quote-mismatch' : 'cfi-not-found',
            content.book.progress.percentage,
            { spineIndex: launch.locator.spineIndex, quote: launch.locator.quote?.exact },
          ))
        }
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [content, progressController, selectedBookId, activateResumeMismatch])

  useEffect(() => {
    if (!content || content.epub || content.pdf || blocks.length === 0) return
    if (content.book.id !== selectedBookId) return
    const anchor = initialAnchorRef.current
    const index = findBlockIndexForOffset(blocks, anchor)
    const revision = scrollRevisionRef.current
    const frame = requestAnimationFrame(() => {
      if (scrollRevisionRef.current !== revision || progressController.getActiveBookId() !== content.book.id) return
      if (anchor > 0) {
        reflowRevisionRef.current = revision
        positionAt(anchor, revision)
      } else {
        virtualizer.scrollToIndex(index, { align: 'start' })
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [blocks, content, virtualizer, progressController, selectedBookId, positionAt])

  const lastLayout = useRef({ content: visibleContent, isPaged })
  const captureModeAnchor = () => {
    if (!visibleContent) return
    const previous = layoutAnchor.current
    const locator = previous?.content === visibleContent && previous.revision === scrollRevisionRef.current
      ? previous.locator
      : visibleContent.epub
        ? (exactAnchorRef.current ? pendingEpubLocatorRef.current : epubViewRef.current?.getCurrentLocator()) ?? pendingEpubLocatorRef.current
        : createTxtLocator(pendingAnchorRef.current, visibleContent.text.length)
    if (locator) layoutAnchor.current = { content: visibleContent, locator, revision: scrollRevisionRef.current }
  }

  useLayoutEffect(() => {
    const previous = lastLayout.current
    lastLayout.current = { content: visibleContent, isPaged }
    if (!visibleContent || previous.content !== visibleContent) {
      layoutAnchor.current = null
      return
    }
    // A failed settings write can roll back the mode without a second button click.
    if (previous.isPaged !== isPaged && !layoutAnchor.current) captureModeAnchor()
    const pending = layoutAnchor.current
    if (!pending) return
    if (pending.content !== visibleContent || pending.revision !== scrollRevisionRef.current) {
      layoutAnchor.current = null
      return
    }
    if (isPaged && (!pagination.snapshot || pagination.snapshot.calculating ||
      (pending.generation !== undefined && pending.generation !== pagination.snapshot.generation))) return
    layoutAnchor.current = null
    const { locator } = pending
    // A resize preserves the reading intent. Invalidating its revision here
    // would discard an in-flight search or chapter jump to the same book.
    const revision = pending.generation === undefined ? ++scrollRevisionRef.current : pending.revision
    const alignPage = () => {
      const scroll = scrollElementRef.current
      if (!isPaged || !scroll || revision !== scrollRevisionRef.current) return
      const pages = pagination.exactPagesRef.current
      if (pages?.length) scroll.scrollTop = pages[findPageIndexForTop(pages, scroll.scrollTop)]!.startTop
      programmaticTopRef.current = scroll.scrollTop
      pagination.syncToScrollTop(scroll.scrollTop)
    }
    if (locator.format === 'epub') {
      epubViewRef.current?.scrollToLocator(locator)
      alignPage()
      exactAnchorRef.current = true
      programmaticTopRef.current = scrollElementRef.current?.scrollTop ?? 0
    } else if (locator.format === 'txt') {
      pendingAnchorRef.current = locator.offset
      reflowRevisionRef.current = revision
      positionAt(locator.offset, revision, alignPage)
    }
  }, [visibleContent, isPaged, pagination.snapshot, positionAt])

  const toolbarScrollTop = useRef<number | null>(null)
  const immersiveRevision = useRef<number | null>(null)
  const layoutContentRef = useRef<BookContent | null>(null)
  useLayoutEffect(() => {
    const previousTop = toolbarScrollTop.current
    toolbarScrollTop.current = null
    const initial = layoutContentRef.current !== visibleContent
    layoutContentRef.current = visibleContent
    const article = scrollElementRef.current?.querySelector('article')
    if (!visibleContent || !article) return
    if (visibleContent.epub) {
      let frame: number | null = null
      const restore = () => {
        if (isPaged || !pendingEpubLocatorRef.current) return
        const targetLocator = pendingEpubLocatorRef.current
        const revision = scrollRevisionRef.current
        exactAnchorRef.current = true
        reflowRevisionRef.current = revision
        if (frame !== null) cancelAnimationFrame(frame)
        frame = requestAnimationFrame(() => {
          frame = null
          if (scrollRevisionRef.current === revision) {
            epubViewRef.current?.scrollToLocator(targetLocator)
            reflowRevisionRef.current = null
          }
        })
      }
      if (!initial) restore()
      let width = article.clientWidth
      const resize = !isPaged && typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
        if (width === article.clientWidth) return
        width = article.clientWidth
        restore()
      }) : null
      resize?.observe(article)
      return () => {
        resize?.disconnect()
        if (frame !== null) {
          cancelAnimationFrame(frame)
          reflowRevisionRef.current = null
        }
      }
    }
    let frame: number | null = null
    // A toolbar-only change keeps the same line boxes. Re-align on exit only
    // if navigation or a reflow moved the anchor into the revealed area.
    const keepLines = previousTop !== null && !isPaged && (immersive || immersiveRevision.current === scrollRevisionRef.current)
    immersiveRevision.current = immersive && keepLines ? scrollRevisionRef.current : null
    const reflow = (preserveTop: number | null = null) => {
      const revision = scrollRevisionRef.current
      const anchor = pendingAnchorRef.current
      // A taller viewport can clamp scrollTop before the first measurement.
      // In paged mode the latest pagination generation owns position restoration.
      if (!isPaged) {
        if (anchor > 0) exactAnchorRef.current = true
        reflowRevisionRef.current = anchor > 0 ? revision : null
        if (positionFrameRef.current !== null) cancelAnimationFrame(positionFrameRef.current)
      }
      if (frame !== null) cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        frame = null
        if (preserveTop !== null && scrollElementRef.current?.scrollTop === preserveTop) {
          programmaticTopRef.current = preserveTop
          reflowRevisionRef.current = null
          return
        }
        immersiveRevision.current = null
        // Drop stale offscreen estimates, then restore mounted heights even if
        // their ResizeObserver already delivered the new measurements.
        const rows = article.querySelectorAll<HTMLParagraphElement>('.text-block[data-index]')
        const sizes = Array.from(rows, (row) => [Number(row.dataset.index), row.offsetHeight] as const)
        virtualizer.measure()
        virtualizer.getTotalSize()
        for (const [index, height] of sizes) {
          if (height > 0) virtualizer.resizeItem(index, height)
        }
        virtualizer.getTotalSize()
        if (isPaged || revision !== scrollRevisionRef.current) return
        if (anchor > 0) positionAt(anchor, revision)
        else virtualizer.scrollToIndex(0, { align: 'start' })
      })
    }
    if (!initial) reflow(keepLines ? previousTop : null)
    let width = article.clientWidth
    const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
      if (width === article.clientWidth) return
      width = article.clientWidth
      reflow()
    }) : null
    resize?.observe(article)
    return () => {
      resize?.disconnect()
      if (frame !== null) {
        cancelAnimationFrame(frame)
        reflowRevisionRef.current = null
      }
    }
  }, [visibleContent, isPaged, immersive, fullscreen, typography.fontFamily, typography.fontSize, typography.lineHeight,
    typography.paragraphSpacing, typography.contentWidth, typography.textAlign])

  useEffect(() => {
    const flush = () => void saveProgress()
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') flush()
    }
    const disposePower = window.congRead.onPowerStateChanged?.((state) => {
      if (state === 'suspend') flush()
    })
    window.addEventListener('blur', flush)
    window.addEventListener('beforeunload', flush)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      disposePower?.()
      window.removeEventListener('blur', flush)
      window.removeEventListener('beforeunload', flush)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      progressController.dispose()
    }
  }, [progressController, saveProgress])

  useEffect(() => setCloseFlush(async () => {
    await Promise.all([saveProgress(), endReadingActivity()])
  }), [saveProgress, endReadingActivity])

  // A large scrollbar jump can arrive before the target row is mounted.
  useLayoutEffect(() => {
    const index = pendingLineRef.current
    const scroll = scrollElementRef.current
    if (index === null || !scroll) return
    const offset = visibleLineOffset(scroll, index)
    if (offset === null) return
    pendingLineRef.current = null
    pendingAnchorRef.current = blocks[index].startOffset + offset
    publishChapterPosition()
    recordPosition()
  }, [virtualItems, blocks, publishChapterPosition, recordPosition])

  const handleScroll = () => {
    const scrollElement = scrollElementRef.current
    if (!scrollElement) return
    if (layoutAnchor.current?.revision === scrollRevisionRef.current) return
    if (isPaged) pagination.syncToScrollTop(scrollElement.scrollTop)
    if (content?.epub) {
      // A page can start in the preceding chapter, and layout widening can clamp
      // scrollTop before reflow finishes. Keep the requested CFI until real input.
      if (exactAnchorRef.current && (reflowRevisionRef.current === scrollRevisionRef.current ||
        Math.abs(scrollElement.scrollTop - programmaticTopRef.current) < 1)) return
      exactAnchorRef.current = false
      const position = epubViewRef.current?.getVisiblePosition()
      if (position) {
        pendingEpubLocatorRef.current = position.locator
        pendingEpubPercentageRef.current = position.percentage
        setReadingPercentage(position.percentage)
        setActiveEpubSpine(position.spineIndex)
        scheduleSave()
      }
      scrollRevisionRef.current += 1
      publishChapterPosition()
      recordPosition()
      return
    }
    // Font/layout changes can clamp scrollTop without calling scrollToFn. Keep the
    // text anchor through measurement and refinement. Input invalidates its revision.
    if (exactAnchorRef.current && (reflowRevisionRef.current === scrollRevisionRef.current ||
      Math.abs(scrollElement.scrollTop - programmaticTopRef.current) < 1)) return
    exactAnchorRef.current = false
    pendingLineRef.current = null
    scrollRevisionRef.current += 1
    const scrollTop = scrollElement.scrollTop
    const scrollableDistance = Math.max(0, scrollElement.scrollHeight - scrollElement.clientHeight)
    const isAtBottom = scrollableDistance > 0 && scrollTop >= scrollableDistance - 1
    const visiblePercentage = scrollableDistance === 0
      ? 100
      : Math.min(100, Math.max(0, Math.round((scrollTop / scrollableDistance) * 1_000) / 10))
    setReadingPercentage(isAtBottom ? 100 : visiblePercentage)

    // Native scroll can arrive before the virtual window updates. Query the complete
    // measured/estimated layout by the real DOM offset, never the previous rendered rows.
    const visible = virtualizer.getVirtualItemForOffset(Math.max(0, scrollTop))
    if (scrollTop <= 0) {
      pendingAnchorRef.current = 0
      scheduleSave()
    } else if (isAtBottom && content) {
      pendingAnchorRef.current = content.text.length
      scheduleSave()
    } else if (visible && blocks[visible.index]) {
      const offset = visibleLineOffset(scrollElement, visible.index)
      if (offset === null) pendingLineRef.current = visible.index
      pendingAnchorRef.current = blocks[visible.index].startOffset + (offset ?? 0)
      scheduleSave()
    }
    publishChapterPosition()
    recordPosition()
  }

  const manualInput = (event: Pick<Event, 'isTrusted'>) => {
    recordInteraction(event)
    exactAnchorRef.current = false
    ++scrollRevisionRef.current
    publishChapterPosition()
  }

  const wheelGesture = useRef({ direction: 0, lastTime: -Infinity })
  useEffect(() => {
    wheelGesture.current = { direction: 0, lastTime: -Infinity }
  }, [isPaged, selectedBookId])

  const focusReadingSurface = () => {
    if (contentRef.current?.pdf) {
      document.querySelector<HTMLElement>('.pdf-reader[tabindex]')?.focus({ preventScroll: true })
      return
    }
    scrollElementRef.current?.focus({ preventScroll: true })
  }

  const adoptCurrentPosition = () => {
    const current = contentRef.current
    releaseResumeMismatch()
    if (current?.epub) {
      const pos = epubViewRef.current?.getVisiblePosition()
      if (pos) {
        pendingEpubLocatorRef.current = pos.locator
        pendingEpubPercentageRef.current = pos.percentage
        setReadingPercentage(pos.percentage)
        setActiveEpubSpine(pos.spineIndex)
      }
      void saveProgress()
    } else if (current?.pdf) {
      const locator = pdfViewRef.current?.getCurrentLocator() ?? createPdfLocator(0)
      const pageCount = pdfViewRef.current?.getPageCount() ?? pdfSummary?.pageCount ?? 1
      const percentage = calculatePdfReadingPercentage(locator.pageIndex, pageCount, locator.y ?? 0)
      pendingPdfLocatorRef.current = locator
      pendingPdfPercentageRef.current = percentage
      setActivePdfPage(locator.pageIndex)
      setReadingPercentage(percentage)
      void saveProgress(locator)
    } else {
      void saveProgress()
    }
    focusReadingSurface()
  }

  const currentReaderLocator = (): Locator | null => {
    const current = contentRef.current
    if (!current) return null
    if (current.epub) return pendingEpubLocatorRef.current
    if (current.pdf) return pdfViewRef.current?.getCurrentLocator() ?? pendingPdfLocatorRef.current ?? createPdfLocator(0)
    return createTxtLocator(pendingAnchorRef.current, current.text.length)
  }

  const restoreSearchOrigin = () => {
    const origin = searchOriginRef.current
    const current = contentRef.current
    if (!origin || !current) return
    setSearchCanReturn(false)
    if (origin.format === 'epub') void navigateEpubLocator(origin)
    else if (origin.format === 'pdf') void navigatePdfLocator(origin)
    else if (origin.format === 'txt') void moveToOffset(origin.offset, current.text.length)
  }

  const handleReaderKey = (event: KeyboardEvent) => {
    const scroll = scrollElementRef.current
    const pdfActive = Boolean(contentRef.current?.pdf)
    if (!scroll && !pdfActive) return
    const command = readerCommandFor(event)
    if (!command) return
    if (command.focus === 'outside-input') {
      if (command.id === 'exit' && !panel && !fullscreen && !immersive) return
      event.preventDefault()
      if (event.repeat && !command.repeat) return
      switch (command.id) {
        case 'search':
        case 'chapters':
        case 'bookmarks': return togglePanel(command.id)
        case 'smaller': return changeSize(-2)
        case 'larger': return changeSize(2)
        case 'immersive': return toggleImmersive()
        case 'fullscreen': return window.congRead.toggleFullscreen()
        case 'exit':
          if (panel === 'typography') return closeTypography()
          if (panel) return togglePanel(panel)
          if (fullscreen) return window.congRead.exitFullscreen()
          return toggleImmersive()
        case 'help': return shortcuts.current?.showModal()
      }
    }
    if (pdfActive) {
      const pdfRoot = document.querySelector('.pdf-reader')
      const target = event.target
      const inPdf = target instanceof Node && Boolean(pdfRoot?.contains(target))
      if (target !== document.body && !inPdf) return
      if (target instanceof Element && target.closest('button, input, select, textarea, a')) return
      event.preventDefault()
      const view = pdfViewRef.current
      if (!view) return
      if (command.id === 'nextPage' || command.id === 'lineDown') view.nextPage()
      else if (command.id === 'previousPage' || command.id === 'lineUp') view.previousPage()
      return
    }
    if (!scroll || (event.target !== scroll && event.target !== document.body)) return
    event.preventDefault()
    manualInput(event)
    moveReadingView(command.id, isPaged
      ? { mode: 'paged', next: () => turnPage(1), previous: () => turnPage(-1) }
      : { mode: 'scroll', element: scroll, lineHeight: typography.fontSize * typography.lineHeight })
  }

  const keyHandler = useRef(handleReaderKey)
  useLayoutEffect(() => { keyHandler.current = handleReaderKey })
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => keyHandler.current(event)
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [])

  useLayoutEffect(() => {
    if (loading || !content) return
    if (openedBookFocusRef.current === content.book.id) {
      if (content.pdf && pdfDocument && document.activeElement === document.body) focusReadingSurface()
      return
    }
    openedBookFocusRef.current = content.book.id
    if (!panel) focusReadingSurface()
  }, [loading, content, panel, pdfDocument])

  const toggleImmersive = () => {
    if (immersive) restoreToolbarFocus.current = true
    else {
      if (searchOpen) closeSearch()
      else setPanel(null)
      focusReadingSurface()
    }
    toolbarScrollTop.current = scrollElementRef.current?.scrollTop ?? null
    dispatchDisplay({ type: 'toggleToolbar' })
  }

  const closePanel = (trigger: HTMLButtonElement | null) => {
    setPanel(null)
    const target = immersive ? scrollElementRef.current : trigger
    target?.focus({ preventScroll: true })
  }
  const closeChapters = () => closePanel(chapterTriggerRef.current)
  const closeSearch = () => {
    ++searchSessionRef.current
    stopSearchHighlights()
    setPdfSearchHighlight(null)
    searchOriginRef.current = null
    setSearchCanReturn(false)
    setPanel(null)
    focusReadingSurface()
  }
  const closeBookmarks = () => closePanel(bookmarkTriggerRef.current)
  const closeAnnotations = () => {
    setAnnotationTarget(null)
    closePanel(annotationTrigger.current)
  }
  const closeTypography = () => closePanel(typographyTriggerRef.current)

  const changeEncoding = (encoding: SourceEncoding, signal: AbortSignal, revision?: string): Promise<Result<EncodingSwitchResult>> => {
    const id = content!.book.id
    const cancel = () => { void window.congRead.cancelEncoding(id).catch(() => undefined) }
    return progressController.runWithEncodingSwitchGuard(id, async () => {
      try {
        const offset = pendingAnchorRef.current
        const saved = useAppStore.getState().books.find(book => book.id === id)
        if (offset !== saved?.progress.anchorOffset) {
          const progress = await window.congRead.updateProgress({ bookId: id, anchorOffset: offset })
          if (!progress.ok) return { applied: false, value: progress }
          updateBook(progress.value)
        }
        if (signal.aborted) {
          return { applied: false, value: { ok: false, error: { code: 'CANCELLED', message: '已取消编码切换。' } } }
        }
        signal.addEventListener('abort', cancel, { once: true })
        const result = await window.congRead.switchEncoding(id, encoding, revision)
        if (result.ok && result.value.state === 'applied' && progressController.getActiveBookId() === id) {
          updateBook(result.value.book)
          setEncodingRevision(value => value + 1)
          return { applied: true, value: result }
        }
        return { applied: false, value: result }
      } finally {
        signal.removeEventListener('abort', cancel)
      }
    })
  }

  const openPanel = (next: NonNullable<typeof panel>) => {
    if (searchOpen) {
      ++searchSessionRef.current
      stopSearchHighlights()
      setPdfSearchHighlight(null)
      searchOriginRef.current = null
      setSearchCanReturn(false)
    }
    if (next === 'search') {
      searchOriginRef.current = currentReaderLocator()
      setSearchCanReturn(false)
    }
    if (next === 'typography') {
      setTypographyScope('global')
      setTypographyDraft({})
      setTypographyPreview(true)
    }
    setPanel(next)
  }

  const togglePanel = (next: 'chapters' | 'search' | 'bookmarks' | 'annotations') => {
    if (panel !== next) return openPanel(next)
    const close = { chapters: closeChapters, search: closeSearch, bookmarks: closeBookmarks, annotations: closeAnnotations }
    close[next]()
  }

  const changeSize = (step: number) => {
    const activeFontSize = effectiveTypography.fontSize
    const next = clampFontSize(activeFontSize + step)
    if (typographyForm || next === activeFontSize) return
    if (selectedBookId && currentBookOverride?.fontSize !== undefined) {
      void saveBookPreferences(selectedBookId, { fontSize: next }).then((err) => {
        if (err) setError(err)
      })
    } else {
      void setFontSize(next)
    }
  }

  const moveToOffset = (offset: number, textLength: number) => {
    if (progressController.isProgressHeld()) releaseResumeMismatch()
    const previousOffset = pendingAnchorRef.current
    pendingAnchorRef.current = offset
    resetReadingPosition(previousOffset)
    setReadingPercentage(Math.round(offset / Math.max(1, textLength) * 1000) / 10)
    ++scrollRevisionRef.current
    publishChapterPosition()
    positionAt(offset, scrollRevisionRef.current)
    return saveProgress()
  }

  const navigateEpubLocator = useCallback((locator: Locator) => {
    if (!content?.epub || locator.format !== 'epub') return Promise.resolve()
    if (progressController.isProgressHeld()) releaseResumeMismatch()
    const total = Math.max(1, content.epub.chapters.length)
    const percentage = Math.round((locator.spineIndex / total) * 10_000) / 100
    pendingEpubLocatorRef.current = locator
    pendingEpubPercentageRef.current = percentage
    setReadingPercentage(percentage)
    setActiveEpubSpine(locator.spineIndex)
    ++scrollRevisionRef.current
    epubViewRef.current?.scrollToLocator(locator)
    publishChapterPosition()
    return saveProgress()
  }, [content, progressController, publishChapterPosition, releaseResumeMismatch, saveProgress])

  const navigatePdfLocator = useCallback((locator: Locator) => {
    if (!content?.pdf || locator.format !== 'pdf') return Promise.resolve()
    const moved = pdfViewRef.current?.goToLocator(locator) ?? false
    if (!moved) return Promise.resolve()
    if (progressController.isProgressHeld()) releaseResumeMismatch()
    const pageCount = pdfViewRef.current?.getPageCount() ?? pdfSummary?.pageCount ?? 1
    const percentage = calculatePdfReadingPercentage(locator.pageIndex, pageCount, locator.y ?? 0)
    pendingPdfLocatorRef.current = locator
    pendingPdfPercentageRef.current = percentage
    setActivePdfPage(locator.pageIndex)
    setReadingPercentage(percentage)
    ++scrollRevisionRef.current
    publishChapterPosition()
    return saveProgress(locator)
  }, [content, pdfSummary?.pageCount, progressController, publishChapterPosition, releaseResumeMismatch, saveProgress])

  const turnPage = (direction: 1 | -1) => {
    if (!pagination.turn(direction)) return false
    exactAnchorRef.current = false
    handleScroll()
    return true
  }

  useImperativeHandle(ref, () => ({
    async goTo(locator: Locator) {
      if (!content) return
      if (content.epub) {
        if (locator.format === 'epub' && content.epub.chapters[locator.spineIndex]) await navigateEpubLocator(locator)
      } else if (content.pdf) {
        await navigatePdfLocator(locator)
      } else if (locator.format === 'txt' && locator.offset >= 0 && locator.offset <= content.text.length) {
        await moveToOffset(locator.offset, content.text.length)
      }
    },
    getCurrentLocator: () => content?.epub && pendingEpubLocatorRef.current
      ? pendingEpubLocatorRef.current
      : content?.pdf
        ? (pdfViewRef.current?.getCurrentLocator() ?? pendingPdfLocatorRef.current ?? createPdfLocator(0))
        : createTxtLocator(pendingAnchorRef.current, content?.text.length ?? 0),
    next: () => content?.pdf ? (pdfViewRef.current?.nextPage() ?? false) : turnPage(1),
    previous: () => content?.pdf ? (pdfViewRef.current?.previousPage() ?? false) : turnPage(-1),
    getSelection: () => window.getSelection(),
    getPaginationState: () => isPaged ? pagination.snapshot : null,
  }))

  const captureSearchNavigation: CaptureSearchNavigation = () => {
    const position = chapterPositionSource.getSnapshot()
    if (!position || !content || content.book.id !== position.bookId) return null
    const session = searchSessionRef.current
    return (hit, freshHash, keyword, isIntentCurrent) => {
      if (!isIntentCurrent() || searchSessionRef.current !== session || !chapterPositionSource.isCurrent(position)) return 'superseded'
      const verified = verifyReaderSearchHit(content, hit, freshHash, position.bookId, position.contentHash, keyword)
      if (verified.kind === 'mismatch') return 'mismatch'
      if (verified.kind === 'epub') {
        const moved = epubViewRef.current?.scrollToSearchHit(verified.spineIndex, keyword, hit.matchOffset) ?? false
        if (!moved) return 'mismatch'
        // scrollToSearchHit publishes the exact match CFI synchronously.
        pendingEpubPercentageRef.current = verified.percentage
        setReadingPercentage(verified.percentage)
        setActiveEpubSpine(verified.spineIndex)
        void saveProgress()
        setSearchCanReturn(true)
        return 'moved'
      }
      void moveToOffset(verified.offset, content.text.length)
      setSearchCanReturn(true)
      return 'moved'
    }
  }

  const navigateChapter = async (item: ChapterItem, revision: string, current: () => boolean) => {
    if (!content || content.book.id !== selectedBookId) return null
    const bookId = selectedBookId
    const scrollRevision = scrollRevisionRef.current
    const response = await window.congRead.chapters.locate({ schemaVersion: 1, bookId: content.book.id,
      revision, contentHash: content.book.contentHash, locator: item.start })
    if (!current() || progressController.getActiveBookId() !== bookId || scrollRevisionRef.current !== scrollRevision) return null
    if (!response.ok) return response.error.code === 'CONFLICT' ? 'conflict' : response.error.message
    if (response.value.chapter?.id !== item.id) return 'conflict'
    await moveToOffset(item.start.offset, content.text.length)
    return null
  }

  const leaveReader = async () => {
    ++searchSessionRef.current
    stopSearchHighlights()
    setPdfSearchHighlight(null)
    const session = progressController.getSessionRevision()
    const bookId = selectedBookId
    await Promise.all([saveProgress(), endReadingActivity()])
    if (progressController.isCurrentSession(bookId, session)) await returnToLibrary()
  }

  if (loading || (content && content.book.id !== selectedBookId)) {
    return <main className="reader-loading" aria-busy="true">{tr('正在打开书籍…', 'Opening book…')}</main>
  }

  if (!content) {
    const heading = openError?.code === 'DRM_NOT_SUPPORTED' ? tr('暂不支持加密书籍', 'DRM-protected books are not supported')
      : openError?.code === 'DECODE_FAILED' ? tr('书籍文件已损坏', 'Book file is corrupted')
      : openError?.code === 'UNSUPPORTED_FILE' ? tr('暂不支持该格式', 'Unsupported file format')
      : tr('无法打开书籍', 'Unable to open book')
    return (
      <main className="reader-loading">
        <h2>{heading}</h2>
        <ErrorBanner message={error ?? openError?.message ?? tr('无法打开书籍。', 'Unable to open book.')} onDismiss={() => setError(null)} />
        <button className="secondary-button" type="button" onClick={() => void returnToLibrary()}>{tr('返回书架', 'Back to Library')}</button>
      </main>
    )
  }

  const epubAnnotationLocator = (record: AnnotationRecord): Locator | null =>
    resolveEpubAnnotationLocator(content, record)

  const pdfAnnotationLocator = (record: AnnotationRecord): Locator | null => {
    const pageCount = pdfViewRef.current?.getPageCount() ?? pdfSummary?.pageCount ?? 0
    return resolvePdfAnnotationLocator(content, record, pageCount)
  }

  const pdfBookKey = `${content.book.id}:${content.book.contentHash}`
  const cachedPdfIndex = pdfTextIndex?.key === pdfBookKey ? pdfTextIndex.index : null

  const bookmarkOffset = (record: AnnotationRecord) => resolveTxtBookmarkOffset(content, record)

  const contentStyle = {
    ...(content.epub ? {} : { height: `${virtualizer.getTotalSize()}px` }),
    '--reader-font-family': typography.fontFamily === null
      ? undefined : `${quoteFontFamily(typography.fontFamily)}, var(--reader-default-font-family)`,
    '--reader-font-size': `${typography.fontSize}px`,
    '--reader-line-height': String(typography.lineHeight),
    '--reader-paragraph-spacing': `${typography.paragraphSpacing}em`,
    '--reader-content-width': `${typography.contentWidth}px`,
    '--reader-text-align': typography.textAlign,
  } satisfies CSSProperties & Record<`--reader-${string}`, string | undefined>

  return (
    <main className="reader-page" data-immersive={immersive || undefined} data-fullscreen={fullscreen}
      data-reading-mode={effectiveReadingMode}>
      <header className="reader-toolbar" hidden={immersive}>
        <div
          className="reading-progress-track"
          role="progressbar"
          aria-label={tr('阅读进度', 'Reading progress')}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={readingPercentage}
          aria-valuetext={`${Math.round(readingPercentage)}%`}
        >
          <span style={{ width: `${readingPercentage}%` }} />
        </div>
        <div className="reader-navigation"><button className="toolbar-button back-button" type="button" onClick={() => void leaveReader()}>
          <span aria-hidden="true">←</span> {readerReturn === 'search' ? tr('搜索结果', 'Results') : tr('书架', 'Library')}
        </button>
        <button ref={chapterTriggerRef} className="toolbar-button chapter-trigger" type="button" aria-expanded={chaptersOpen}
          aria-controls="book-chapters" onClick={() => togglePanel('chapters')}>{tr('目录', 'Contents')}</button>
        <button ref={searchTriggerRef} className="toolbar-button search-trigger" type="button" aria-expanded={searchOpen}
          aria-controls="book-search" onClick={() => togglePanel('search')}>{tr('搜索', 'Search')}</button>
        <button ref={bookmarkTriggerRef} className="toolbar-button bookmark-trigger" type="button" aria-expanded={bookmarksOpen}
          aria-controls="book-bookmarks" onClick={() => togglePanel('bookmarks')}>{tr('书签', 'Bookmarks')}</button>
        <button ref={annotationTrigger} className="toolbar-button annotation-trigger" aria-expanded={panel === 'annotations'}
          aria-controls="book-annotations" onClick={() => togglePanel('annotations')}>{tr('批注', 'Notes')}</button>
        <BookmarkButton key={`${content.book.id}:${content.book.contentHash}`} positionSource={chapterPositionSource}
          getEpubBookmark={content.epub ? () => {
            const locator = pendingEpubLocatorRef.current
            return exactAnchorRef.current && locator
              ? { locator, quote: locator.quote?.exact ?? null }
              : epubViewRef.current?.getVisiblePosition() ?? null
          } : undefined}
          getCustomBookmark={content.pdf ? () => {
            const locator = pdfViewRef.current?.getCurrentLocator() ?? pendingPdfLocatorRef.current ?? createPdfLocator(activePdfPage)
            return { locator, quote: locator.quote?.exact ?? null }
          } : undefined}
          onAdded={() => setBookmarkRefresh((version) => version + 1)} />
        </div>
        <h1 title={content.book.title}>{content.book.title}</h1>
        <div className="reader-tools">
          <button ref={immersiveTrigger} className="toolbar-button immersive-trigger" type="button"
            title={tr('沉浸阅读', 'Immersive reading')} onClick={toggleImmersive}>{tr('沉浸', 'Focus')}</button>
          <button className="toolbar-button fullscreen-trigger" type="button"
            aria-label={fullscreen ? tr('退出全屏', 'Exit fullscreen') : tr('进入全屏', 'Enter fullscreen')}
            title={fullscreen ? tr('退出全屏', 'Exit fullscreen') : tr('进入全屏', 'Enter fullscreen')}
            onClick={() => window.congRead.toggleFullscreen()}>
            <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor"
              strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d={fullscreen
                ? 'M2 6h4V2m6 0v4h4M2 12h4v4m6 0v-4h4'
                : 'M2 6V2h4m6 0h4v4M2 12v4h4m6 0h4v-4'} />
            </svg>
          </button>
          <ThemeButton className="toolbar-button theme-trigger" onOpen={onOpenTheme} />
          <button ref={typographyTriggerRef} className="toolbar-button typography-trigger" type="button"
            aria-expanded={panel === 'typography'} aria-controls="reader-typography"
            onClick={() => panel === 'typography' ? closeTypography() : openPanel('typography')}>{tr('排版', 'Type')}</button>
          <div className="font-controls" aria-label={tr('字号设置', 'Font size')}>
            <button
              className="toolbar-button font-small"
              type="button"
              aria-label={tr('减小字号', 'Decrease font size')}
              disabled={Boolean(typographyForm) || effectiveTypography.fontSize <= MIN_FONT_SIZE}
              onClick={() => changeSize(-2)}
            >A</button>
            <span aria-live="polite">{typography.fontSize}</span>
            <button
              className="toolbar-button font-large"
              type="button"
              aria-label={tr('增大字号', 'Increase font size')}
              disabled={Boolean(typographyForm) || effectiveTypography.fontSize >= MAX_FONT_SIZE}
              onClick={() => changeSize(2)}
            >A</button>
          </div>
          <button type="button" className="toolbar-button shortcut-trigger" aria-haspopup="dialog"
            aria-controls="reader-shortcuts" aria-label={tr('快捷键说明', 'Keyboard shortcuts')} title={tr('快捷键说明', 'Keyboard shortcuts')}
            onClick={() => shortcuts.current?.showModal()}>
            <svg width="21" height="16" viewBox="0 0 21 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
              <rect x="1" y="1" width="19" height="14" rx="2.5" />
              <path d="M4 5h2m2 0h2m2 0h2m2 0h1M4 8h2m2 0h2m2 0h2m2 0h1M6 11h9" />
            </svg>
          </button>
          <span className="reading-progress-label">{Math.round(readingPercentage)}%</span>
        </div>
      </header>
      {immersive && <button type="button" className="toolbar-button toolbar-recall" onClick={toggleImmersive}
        aria-label={tr('退出沉浸，显示工具栏', 'Exit immersive mode and show toolbar')} title={tr('显示工具栏', 'Show toolbar')}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
          <path d="M2 3h12M3 7l5 5 5-5" />
        </svg>
      </button>}
      <ShortcutDialog dialogRef={shortcuts} />
      <ErrorBanner message={error} onDismiss={() => setError(null)} />
      {resumeMismatch && resumeBannerVisible && (
        <div className="resume-mismatch-banner" data-testid="resume-mismatch-banner" role="alert">
          <div className="resume-mismatch-copy">
            <strong>{tr('无法回到上次阅读位置，已保留原记录，暂不自动覆盖。', 'Unable to restore your last reading position. The saved record is preserved.')}</strong>
            <span>
              {localizeMessage(resumeMismatch.savedSummary, locale)}
              {resumeMismatch.savedQuote ? (locale === 'en' ? ` · Quote: "${resumeMismatch.savedQuote}"` : ` · 原句：“${resumeMismatch.savedQuote}”`) : ''}
            </span>
          </div>
          <div className="resume-mismatch-actions">
            <button type="button" className="secondary-button" onClick={() => openPanel('chapters')}>{tr('打开目录', 'Open Contents')}</button>
            <button type="button" className="secondary-button" onClick={() => openPanel('search')}>{tr('搜索正文', 'Search Book')}</button>
            <button type="button" className="primary-button" onClick={adoptCurrentPosition}>{tr('从当前位置继续', 'Continue from here')}</button>
            <button type="button" className="toolbar-button" onClick={() => {
              setResumeBannerVisible(false)
              focusReadingSurface()
            }}>{tr('暂不覆盖', 'Keep saved')}</button>
          </div>
        </div>
      )}
      <div className={`reader-body${chaptersOpen ? ' chapters-open' : ''}`}>
      {chaptersOpen && (content.epub
        ? <EpubChapterPanel items={content.epub.navigation} activeSpineIndex={activeEpubSpine}
            onClose={closeChapters} onNavigate={(item) => { void navigateEpubLocator(item.locator) }} />
        : content.pdf
          ? <PdfChapterPanel items={pdfSummary?.outline ?? []} loading={pdfSummary === null && pdfDocument !== null}
              truncated={pdfSummary?.outlineTruncated} activePageIndex={activePdfPage}
              onClose={closeChapters} onNavigate={(locator) => { void navigatePdfLocator(locator) }} />
          : <ChapterPanel key={`${content.book.id}:${content.book.contentHash}`} bookId={content.book.id}
              contentIdentity={{ contentHash: content.book.contentHash, contentLength: content.text.length }}
              positionSource={chapterPositionSource} onClose={closeChapters} onNavigate={navigateChapter} />)}
      {searchOpen && (content.pdf
        ? <PdfSearchPanel key={pdfBookKey} bookId={content.book.id} contentHash={content.book.contentHash}
            document={pdfDocument} cachedIndex={cachedPdfIndex}
            getPreservePages={() => new Set(pdfViewRef.current?.getVisiblePages() ?? [])}
            onIndexReady={(index) => setPdfTextIndex({ key: pdfBookKey, index })}
            onSelectHit={(hit, query) => {
              setPdfSearchHighlight({ pageIndex: hit.pageIndex, keyword: query, matchOffset: hit.matchOffset })
              setSearchCanReturn(true)
              void navigatePdfLocator(hit.locator)
            }}
            onClearHighlight={() => setPdfSearchHighlight(null)}
            canReturnOrigin={searchCanReturn}
            onReturnOrigin={restoreSearchOrigin}
            onClose={closeSearch} />
        : <BookSearchPanel bookId={content.book.id} contentHash={content.book.contentHash} format={content.epub ? 'epub' : 'txt'}
            captureNavigation={captureSearchNavigation} publishHighlights={publishSearchHighlights}
            canReturnOrigin={searchCanReturn} onReturnOrigin={restoreSearchOrigin} onClose={closeSearch} />)}
      {bookmarksOpen && <BookmarkPanel key={`${content.book.id}:${content.book.contentHash}`} bookId={content.book.id}
        refresh={bookmarkRefresh} offsetFor={bookmarkOffset}
        locatorFor={content.epub ? epubAnnotationLocator : content.pdf ? pdfAnnotationLocator : undefined}
        onNavigate={(offset) => void moveToOffset(offset, content.text.length)}
        onNavigateLocator={content.epub
          ? (locator) => void navigateEpubLocator(locator)
          : content.pdf ? (locator) => void navigatePdfLocator(locator) : undefined}
        onClose={closeBookmarks} />}
      {panel === 'annotations' && <AnnotationPanel key={'marks:' + content.book.id + content.book.contentHash}
        book={content.book} page={marks.current} target={annotationTarget} reload={marks.reload}
        offsetFor={item => markOffset(content, item)}
        locatorFor={content.epub ? epubAnnotationLocator : content.pdf ? pdfAnnotationLocator : undefined}
        onClose={closeAnnotations}
        onNavigate={offset => {
          closeAnnotations()
          scrollElementRef.current?.focus({ preventScroll: true })
          void moveToOffset(offset, content.text.length)
        }}
        onNavigateLocator={content.epub
          ? (locator) => {
              closeAnnotations()
              scrollElementRef.current?.focus({ preventScroll: true })
              void navigateEpubLocator(locator)
            }
          : content.pdf
            ? (locator) => {
                closeAnnotations()
                void navigatePdfLocator(locator)
              }
            : undefined} />}
      {typographyForm && <TypographyPanel book={content.book} saved={panelSavedTypography} draft={typographyDraft} resolved={typographyForm}
        readingMode={panelReadingMode} savingReadingMode={savingReadingMode}
        scope={typographyScope}
        hasBookOverride={hasBookOverride}
        onScopeChange={(nextScope) => {
          setTypographyScope(nextScope)
          setTypographyDraft({})
          setTypographyPreview(true)
        }}
        onResetBookOverride={async () => {
          captureModeAnchor()
          const err = await saveBookPreferences(content.book.id, null)
          if (err === null) {
            setTypographyDraft({})
            setTypographyPreview(true)
          }
          return err
        }}
        onChangeReadingMode={(mode) => {
          captureModeAnchor()
          return typographyScope === 'book'
            ? saveBookPreferences(content.book.id, { readingMode: mode })
            : setReadingMode(mode)
        }}
        onSwitchEncoding={changeEncoding}
        onChange={setTypographyDraft}
        onPreview={setTypographyPreview}
        onSave={(changes) => typographyScope === 'book'
          ? saveBookPreferences(content.book.id, changes)
          : saveTypography(changes)}
        onClose={closeTypography} />}
      <div className="reader-stage" ref={stageRef}>
      {content.pdf ? (
        <PdfBookView
          key={`${content.book.id}:${content.book.contentHash}`}
          ref={pdfViewRef}
          bookId={content.book.id}
          contentHash={content.book.contentHash}
          bytes={content.pdf.bytes}
          marks={marks.current?.items}
          searchHighlight={pdfSearchHighlight}
          initialLocator={initialPdfLocatorRef.current}
          onDocumentReady={setPdfDocument}
          onSummaryLoaded={setPdfSummary}
          onPageChange={(pageIndex) => setActivePdfPage(pageIndex)}
          onLocatorChange={(locator, percentage) => {
            pendingPdfLocatorRef.current = locator
            pendingPdfPercentageRef.current = percentage
            setActivePdfPage(locator.pageIndex)
            setReadingPercentage(percentage)
            scheduleSave()
            recordPosition()
          }}
          onResumeMismatch={(mismatch) => {
            if (mismatch.reason === 'page-out-of-range') {
              setActivePdfPage(0)
              setReadingPercentage(0)
            }
            activateResumeMismatch(createResumeMismatch(
              'pdf',
              mismatch.reason,
              content.book.progress.percentage,
              { pageIndex: mismatch.savedLocator.pageIndex, quote: mismatch.savedLocator.quote?.exact },
            ))
          }}
          onLoadError={(pdfErr) => setError(pdfErr.message)}
        />
      ) : (
      <>
      <div className="reader-scroll" ref={scrollElementRef} onScroll={handleScroll} data-testid="reader-scroll" tabIndex={0}
        data-text-scroll={!isPaged && !content.epub && !content.pdf || undefined}
        data-paged={isPaged || undefined}
        style={isPaged ? ({
          '--paged-bottom-clip': `${pagination.bottomClipPx}px`,
          '--paged-viewport-height': `${pagination.viewportHeightPx || 600}px`,
        } as CSSProperties) : undefined}
        aria-label={tr('阅读正文', 'Reading content')}
        onWheel={(event) => {
          if (!isPaged) return manualInput(event)
          if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey ||
            !event.deltaY || Math.abs(event.deltaX) > Math.abs(event.deltaY) ||
            (event.target instanceof Element && event.target.closest('input,textarea,select,[contenteditable],dialog'))) return
          // One turn per touchpad burst. Reversing direction starts a new gesture immediately.
          const direction = event.deltaY > 0 ? 1 : -1
          const previous = wheelGesture.current
          wheelGesture.current = { direction, lastTime: event.timeStamp }
          if (direction === previous.direction && event.timeStamp - previous.lastTime < 160) return
          manualInput(event)
          turnPage(direction)
        }}
        onClick={(event) => {
          if (!isPaged || event.defaultPrevented || event.button !== 0 || event.detail > 1 ||
            event.ctrlKey || event.metaKey || event.altKey || event.shiftKey ||
            (event.target instanceof Element && event.target.closest('a,button,input,textarea,select,[contenteditable],[role="button"],dialog'))) return
          const selection = window.getSelection()
          if (selection && !selection.isCollapsed) return
          const { left, width } = event.currentTarget.getBoundingClientRect()
          if (!width) return
          const x = (event.clientX - left) / width
          if (x < 1 / 3) turnPage(-1)
          else if (x > 2 / 3) turnPage(1)
        }}
        onPointerDown={(event) => { if (event.pointerType !== 'touch') manualInput(event) }}
        onTouchStart={manualInput}
        onTouchMove={recordInteraction}
        onKeyDown={(event) => {
          if (event.key === 'Home' || event.key === 'End') manualInput(event)
        }}>
        <article
          className="reader-content"
          data-book-id={content.book.id}
          data-content-hash={content.book.contentHash}
          style={contentStyle}
          aria-label={content.book.title}
        >
          {content.epub ? (
            <EpubReflowView
              ref={epubViewRef}
              payload={content.epub}
              typography={typography}
              marks={marks.current?.items}
              onNavigateInternal={(spineIndex, fragment) => {
                epubViewRef.current?.scrollToSpine(spineIndex, fragment)
                const pos = epubViewRef.current?.getVisiblePosition()
                if (pos) {
                  pendingEpubLocatorRef.current = pos.locator
                  pendingEpubPercentageRef.current = pos.percentage
                  setReadingPercentage(pos.percentage)
                  setActiveEpubSpine(pos.spineIndex)
                  void saveProgress()
                }
              }}
              onVisibleLocatorChange={(locator, percentage) => {
                exactAnchorRef.current = true
                programmaticTopRef.current = scrollElementRef.current?.scrollTop ?? 0
                pendingEpubLocatorRef.current = locator
                pendingEpubPercentageRef.current = percentage
                setReadingPercentage(percentage)
                setActiveEpubSpine(locator.spineIndex)
              }}
            />
          ) : virtualItems.map((virtualItem) => {
            const block = blocks[virtualItem.index]
            // A newline can occupy its own block at the size boundary.
            const endsParagraph = block.text.endsWith('\n') && block.endOffset > 1 && content.text[block.endOffset - 2] !== '\n'
            return (
              <p
                key={block.id}
                ref={virtualizer.measureElement}
                data-index={virtualItem.index}
                data-paragraph-end={endsParagraph || undefined}
                className="text-block"
                style={{ transform: `translateY(${virtualItem.start}px)` }}
              >
                {block.text}
              </p>
            )
          })}
        </article>
        {isPaged && <div aria-hidden="true" data-page-spacer="" style={{ height: pagination.tailSpace }} />}
      </div>
      {isPaged && pagination.snapshot && (
        <footer className="reader-page-footer" data-testid="reader-page-footer" role="status" aria-live="polite">
          <button type="button" disabled={pagination.snapshot.calculating || pagination.snapshot.atStart}
            onClick={() => turnPage(-1)}>{tr('上一页', 'Prev')}</button>
          <span>{locale === 'en'
            ? `Page ${pagination.snapshot.currentPage} / ${pagination.snapshot.totalPages}`
            : `第 ${pagination.snapshot.currentPage} / ${pagination.snapshot.totalPages} 页`}</span>
          <button type="button" disabled={pagination.snapshot.calculating || pagination.snapshot.atEnd}
            onClick={() => turnPage(1)}>{tr('下一页', 'Next')}</button>
        </footer>
      )}
      </>
      )}
      </div>
      <SelectionToolbar key={content.book.id + content.book.contentHash} scrollRef={scrollElementRef}
        stageRef={stageRef} content={content} blocks={blocks} onCreated={marks.reload} />
      </div>
    </main>
  )
})
