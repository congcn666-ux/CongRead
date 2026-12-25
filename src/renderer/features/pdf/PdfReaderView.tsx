import { PdfLinkLayer } from './PdfLinkLayer'
import { localizeMessage, useLocale, useTr } from '../../i18n'
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react'
import type { AnnotationRecord } from '../../../shared/ipc/contracts'
import type { PdfLocator } from '../../../shared/locator'
import { foldPdfSearchText } from './search'
import {
  buildPdfProgressLocator,
  calculatePdfReadingPercentage,
  computeContinuousScrollTopForLocator,
  extractNormalizedYFromScroll,
  updateBoundedPageTextSample,
} from './locator'
import {
  clampPdfScale,
  computePdfRenderWindow,
  DEFAULT_PDF_OVERSCAN,
  MAX_PDF_SCALE,
  MIN_PDF_SCALE,
  PdfPageRenderController,
  type PdfDocumentLike,
  type PdfPageRenderState,
  type PdfViewportLike,
} from './renderer'
import {
  extractPdfPageText,
  readPdfTextSelection,
  type PdfPageTextExtraction,
  type PdfTextSelectionSnapshot,
} from './text-layer'
import {
  clampPdfPageIndex,
  computeContinuousPageLayout,
  findVisibleContinuousPages,
  formatPdfZoomPercent,
  parsePdfPageInput,
  PDF_DEFAULT_PAGE_HEIGHT,
  PDF_DEFAULT_PAGE_WIDTH,
  PDF_PAGE_GAP,
  PDF_ZOOM_PRESETS,
  resolveEffectivePdfScale,
  stepPdfZoom,
  type PdfDisplayMode,
  type PdfPageSize,
  type PdfZoomMode,
} from './view-state'
import './pdf-view.css'

export interface PdfSearchHighlight {
  readonly pageIndex: number
  readonly keyword: string
  readonly matchOffset?: number
}

export interface PdfResumeMismatch {
  readonly reason: 'page-out-of-range' | 'quote-mismatch'
  readonly savedLocator: PdfLocator
  readonly pageCount: number
}

export interface PdfReaderViewHandle {
  goToPage(pageIndex: number): boolean
  goToLocator(locator: PdfLocator): boolean
  nextPage(): boolean
  previousPage(): boolean
  setZoomMode(mode: PdfZoomMode): void
  setCustomScale(scale: number): void
  setDisplayMode(mode: PdfDisplayMode): void
  getCurrentPageIndex(): number
  getCurrentLocator(): PdfLocator
  getPageCount(): number
  getVisiblePages(): readonly number[]
  getEffectiveScale(): number
  getDisplayMode(): PdfDisplayMode
  getZoomMode(): PdfZoomMode
  getSelectedText(): PdfTextSelectionSnapshot | null
  getController(): PdfPageRenderController | null
}

export interface PdfReaderViewProps<V extends PdfViewportLike = PdfViewportLike> {
  readonly document: PdfDocumentLike<V> | null
  readonly bookId?: string
  readonly contentHash?: string
  readonly marks?: readonly AnnotationRecord[]
  readonly searchHighlight?: PdfSearchHighlight | null
  readonly initialPageIndex?: number
  readonly initialLocator?: PdfLocator
  readonly initialDisplayMode?: PdfDisplayMode
  readonly initialZoomMode?: PdfZoomMode
  readonly initialScale?: number
  readonly isScanned?: boolean
  readonly overscan?: number
  readonly devicePixelRatio?: number
  readonly maxCachedPages?: number
  readonly maxCachedBytes?: number
  readonly defaultViewportWidth?: number
  readonly defaultViewportHeight?: number
  readonly onPageChange?: (pageIndex: number, pageCount: number) => void
  readonly onLocatorChange?: (locator: PdfLocator, percentage: number) => void
  readonly onResumeMismatch?: (mismatch: PdfResumeMismatch) => void
  readonly onZoomChange?: (scale: number, zoomMode: PdfZoomMode) => void
  readonly onDisplayModeChange?: (displayMode: PdfDisplayMode) => void
  readonly onTextLayerStateChange?: (state: { readonly pageIndex: number; readonly hasText: boolean; readonly isScanned: boolean }) => void
}

interface PageSurfaceProps<V extends PdfViewportLike> {
  readonly source: PdfDocumentLike<V>
  readonly onNavigate: (pageIndex: number) => void
  readonly pageIndex: number
  readonly scale: number
  readonly controller: PdfPageRenderController<V>
  readonly state: PdfPageRenderState
  readonly width: number
  readonly height: number
  readonly top?: number
  readonly left?: number
  readonly marks?: readonly AnnotationRecord[]
  readonly searchHighlight?: PdfSearchHighlight | null
  readonly onTextExtracted?: (pageIndex: number, hasText: boolean, text: string) => void
}

function findHighlightedRuns(
  extraction: PdfPageTextExtraction | null,
  highlight: PdfSearchHighlight | null | undefined,
  pageIndex: number,
) {
  if (!extraction || !highlight || highlight.pageIndex !== pageIndex || !highlight.keyword.trim()) return []
  const needle = foldPdfSearchText(highlight.keyword.trim())
  const hay = foldPdfSearchText(extraction.text)
  if (!needle || !hay) return []

  let matchStart = -1
  if (highlight.matchOffset !== undefined) {
    let bestDistance = Infinity
    let from = 0
    while (from <= hay.length - needle.length) {
      const idx = hay.indexOf(needle, from)
      if (idx < 0) break
      const dist = Math.abs(idx - highlight.matchOffset)
      if (dist < bestDistance) {
        bestDistance = dist
        matchStart = idx
      }
      from = idx + 1
    }
  } else {
    matchStart = hay.indexOf(needle)
  }
  if (matchStart < 0) return []
  const matchEnd = matchStart + needle.length
  return extraction.runs.filter(run => run.startOffset < matchEnd && run.endOffset > matchStart)
}

function PdfPageSurface<V extends PdfViewportLike>({
  source, onNavigate,
  pageIndex, scale, controller, state, width, height, top, left, marks, searchHighlight, onTextExtracted,
}: PageSurfaceProps<V>) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const [textExtraction, setTextExtraction] = useState<PdfPageTextExtraction | null>(null)
  const textLayer = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (!textLayer.current || !textExtraction) return
    // Read natural widths together before fitting the selection layer to PDF advances.
    const spans = Array.from(textLayer.current.querySelectorAll<HTMLElement>('.pdf-text-run'))
    const widths = spans.map(span => parseFloat(getComputedStyle(span).width))
    spans.forEach((span, i) => {
      const run = textExtraction.runs[i]
      const scaleX = widths[i] > 0 ? run.width / widths[i] : 1
      span.style.transform = `rotate(${run.angleDeg}deg) scaleX(${scaleX})`
    })
  }, [textExtraction])
  const extractedCallbackRef = useRef(onTextExtracted)
  extractedCallbackRef.current = onTextExtracted

  const attachRef = useCallback((node: HTMLCanvasElement | null) => {
    const previous = canvasRef.current
    if (previous && previous !== node) {
      controller.detachCanvas(pageIndex, previous)
    }
    canvasRef.current = node
    if (node) controller.attachCanvas(pageIndex, node)
  }, [controller, pageIndex])

  useEffect(() => {
    let stale = false
    void controller.loadPage(pageIndex)
      .then(page => extractPdfPageText(page, pageIndex, scale))
      .then(extracted => {
        if (stale) return
        setTextExtraction(extracted)
        extractedCallbackRef.current?.(pageIndex, extracted.hasText, extracted.text)
      })
      .catch(() => {
        if (!stale) setTextExtraction(null)
      })
    return () => { stale = true }
  }, [controller, pageIndex, scale])

  const locale = useLocale()
  const tr = useTr()
  const renderedWidth = state.cssWidth ?? width
  const renderedHeight = state.cssHeight ?? height
  const highlightedRuns = useMemo(
    () => findHighlightedRuns(textExtraction, searchHighlight, pageIndex),
    [textExtraction, searchHighlight, pageIndex],
  )
  const pageMarks = useMemo(() => {
    if (!marks?.length) return []
    return marks.filter((mark) => {
      if (mark.kind === 'bookmark' || mark.orphaned || mark.start.format !== 'pdf') return false
      const endPage = mark.end?.format === 'pdf' ? mark.end.pageIndex : mark.start.pageIndex
      return mark.start.pageIndex <= pageIndex && endPage >= pageIndex
    })
  }, [marks, pageIndex])
  const frameStyle = top === undefined
    ? { width: `${renderedWidth}px`, height: `${renderedHeight}px` }
    : {
      position: 'absolute' as const,
      top: `${top}px`,
      left: `${left ?? PDF_PAGE_GAP}px`,
      width: `${renderedWidth}px`,
      height: `${renderedHeight}px`,
    }

  return (
    <section
      className="pdf-page-frame"
      aria-label={locale === 'en' ? `Page ${pageIndex + 1}` : `第 ${pageIndex + 1} 页`}
      data-page-index={pageIndex}
      data-render-status={state.status}
      data-has-text={textExtraction ? String(textExtraction.hasText) : 'unknown'}
      style={frameStyle}
    >
      <canvas ref={attachRef} className="pdf-page-canvas" aria-hidden="true" />
      {pageMarks.length > 0 && (
        <div className="pdf-annotation-layer" aria-hidden="true" data-pdf-marks-page={pageIndex}>
          {pageMarks.map((mark) => {
            const start = mark.start as PdfLocator
            const end = mark.end?.format === 'pdf' ? mark.end : null
            const hasBox = start.pageIndex === pageIndex &&
              start.x !== undefined && start.y !== undefined &&
              (!end || end.pageIndex === pageIndex)
            if (hasBox) {
              const endX = end?.x ?? Math.min(1, start.x! + 0.12)
              const endY = end?.y ?? Math.min(1, start.y! + 0.03)
              const boxWidth = Math.max(0.015, endX - start.x!)
              const boxHeight = Math.max(0.018, endY - start.y!)
              return (
                <span
                  key={mark.id}
                  className={`pdf-mark-overlay pdf-mark-${mark.kind}`}
                  data-pdf-mark-id={mark.id}
                  data-mark-kind={mark.kind}
                  style={{
                    left: `${start.x! * 100}%`,
                    top: `${start.y! * 100}%`,
                    width: `${Math.min(1 - start.x!, boxWidth) * 100}%`,
                    height: `${Math.min(1 - start.y!, boxHeight) * 100}%`,
                  }}
                />
              )
            }
            return (
              <span
                key={mark.id}
                className={`pdf-mark-page-badge pdf-mark-${mark.kind}`}
                data-pdf-mark-id={mark.id}
                data-mark-kind={mark.kind}
              />
            )
          })}
        </div>
      )}
      {highlightedRuns.length > 0 && (
        <div className="pdf-search-layer" aria-hidden="true" data-pdf-search-page={pageIndex}>
          {highlightedRuns.map((run) => (
            <span
              key={run.index}
              className="pdf-search-highlight"
              data-pdf-search-highlight="active"
              style={{
                left: `${run.left}px`,
                top: `${run.top}px`,
                width: `${run.width}px`,
                height: `${run.height}px`,
                transform: run.angleDeg ? `rotate(${run.angleDeg}deg)` : undefined,
              }}
            />
          ))}
        </div>
      )}
      <div
        ref={textLayer}
        className="pdf-text-layer"
        data-pdf-text-page={pageIndex}
        aria-label={locale === 'en' ? `Page ${pageIndex + 1} text layer` : `第 ${pageIndex + 1} 页文字层`}
      >
        {textExtraction?.runs.map(run => (
          <span
            key={run.index}
            className="pdf-text-run"
            data-pdf-run-index={run.index}
            data-norm-x={run.normX}
            data-norm-y={run.normY}
            data-norm-w={run.normWidth}
            data-norm-h={run.normHeight}
            style={{
              left: `${run.left}px`,
              top: `${run.top}px`,
              width: 'max-content',
              height: `${run.height}px`,
              fontSize: `${run.fontSize}px`,
            }}
          >
            {run.text}
          </span>
        ))}
      </div>
      {state.status === 'rendered' && (
        <PdfLinkLayer source={source} controller={controller} pageIndex={pageIndex} onNavigate={onNavigate} />
      )}
      {state.status === 'rendering' && (
        <div className="pdf-page-status" role="status">
          {locale === 'en' ? `Rendering page ${pageIndex + 1}…` : `正在渲染第 ${pageIndex + 1} 页…`}
        </div>
      )}
      {state.status === 'error' && (
        <div className="pdf-page-status pdf-page-status-error" role="alert">
          <span>{state.error?.message ? localizeMessage(state.error.message, locale) : tr('页面渲染失败，请重试。', 'Page rendering failed. Please try again.')}</span>
          <button
            type="button"
            className="pdf-page-retry"
            onClick={() => controller.retryPage(pageIndex)}
          >
            {locale === 'en' ? `Retry page ${pageIndex + 1}` : `重试第 ${pageIndex + 1} 页`}
          </button>
        </div>
      )}
    </section>
  )
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable
}

export const PdfReaderView = forwardRef<PdfReaderViewHandle, PdfReaderViewProps>(function PdfReaderView({
  document,
  bookId,
  contentHash,
  marks,
  searchHighlight,
  initialPageIndex = 0,
  initialLocator,
  initialDisplayMode = 'continuous',
  initialZoomMode = 'fit-width',
  initialScale = 1,
  isScanned,
  overscan = DEFAULT_PDF_OVERSCAN,
  devicePixelRatio,
  maxCachedPages,
  maxCachedBytes,
  defaultViewportWidth = 800,
  defaultViewportHeight = 600,
  onPageChange,
  onLocatorChange,
  onResumeMismatch,
  onZoomChange,
  onDisplayModeChange,
  onTextLayerStateChange,
}, ref) {
  const locale = useLocale()
  const tr = useTr()
  const pageCount = document && Number.isSafeInteger(document.numPages) && document.numPages > 0 ? document.numPages : 0
  const effectiveDpr = devicePixelRatio ?? (typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1)
  const isInitialPageOutOfRange = Boolean(
    initialLocator && pageCount > 0 && (initialLocator.pageIndex < 0 || initialLocator.pageIndex >= pageCount),
  )
  const resolvedInitialPage = isInitialPageOutOfRange ? 0 : (initialLocator ? initialLocator.pageIndex : initialPageIndex)

  const [displayMode, setDisplayModeState] = useState<PdfDisplayMode>(initialDisplayMode)
  const [zoomMode, setZoomModeState] = useState<PdfZoomMode>(initialZoomMode)
  const [customScale, setCustomScaleState] = useState<number>(() => clampPdfScale(initialScale))
  const [currentPageIndex, setCurrentPageIndex] = useState<number>(() => clampPdfPageIndex(resolvedInitialPage, pageCount))
  const [currentNormalizedY, setCurrentNormalizedY] = useState<number>(() => (isInitialPageOutOfRange ? 0 : (initialLocator?.y ?? 0)))
  const [visibleContinuousPages, setVisibleContinuousPages] = useState<number[]>(() =>
    pageCount > 0 ? [clampPdfPageIndex(resolvedInitialPage, pageCount)] : [],
  )
  const [pageInput, setPageInput] = useState<string>(() => (pageCount > 0 ? String(clampPdfPageIndex(resolvedInitialPage, pageCount) + 1) : ''))
  const [pageInputError, setPageInputError] = useState<string | null>(null)
  const [containerSize, setContainerSize] = useState<{ width: number; height: number }>({
    width: defaultViewportWidth,
    height: defaultViewportHeight,
  })
  const [defaultPageSize, setDefaultPageSize] = useState<PdfPageSize>({
    width: PDF_DEFAULT_PAGE_WIDTH,
    height: PDF_DEFAULT_PAGE_HEIGHT,
  })
  const [measuredVersion, setMeasuredVersion] = useState(0)
  const measuredSizesRef = useRef<Map<number, PdfPageSize>>(new Map())
  const [pageTextPresence, setPageTextPresence] = useState<ReadonlyMap<number, boolean>>(() => new Map())
  const pageTextSamplesRef = useRef<Map<number, string>>(new Map())
  const [textSampleVersion, setTextSampleVersion] = useState(0)

  const [, setRenderRevision] = useState(0)
  const [controller, setController] = useState<PdfPageRenderController | null>(null)
  const scrollerRef = useRef<HTMLDivElement | null>(null)
  const pendingScrollTargetRef = useRef<PdfLocator | null>(null)
  const suppressScrollTrackingRef = useRef(false)
  const lastReportedLocatorKeyRef = useRef<string | null>(null)
  const initialLocatorRef = useRef<PdfLocator | undefined>(initialLocator)
  initialLocatorRef.current = initialLocator
  const initialMismatchRef = useRef(isInitialPageOutOfRange)
  const initialQuoteCheckedRef = useRef(false)
  const previousScaleRef = useRef<number>(0)

  const currentPageSize = measuredSizesRef.current.get(currentPageIndex) ?? defaultPageSize
  const effectiveScale = resolveEffectivePdfScale(
    zoomMode,
    customScale,
    containerSize.width,
    currentPageSize.width,
  )

  const continuousLayout = useMemo(
    () => computeContinuousPageLayout(pageCount, effectiveScale, measuredSizesRef.current, defaultPageSize),
    // measuredVersion tracks updates to measuredSizesRef
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pageCount, effectiveScale, defaultPageSize, measuredVersion],
  )

  const configRef = useRef({ effectiveScale, effectiveDpr, overscan, maxCachedPages, maxCachedBytes })
  configRef.current = { effectiveScale, effectiveDpr, overscan, maxCachedPages, maxCachedBytes }
  const callbacksRef = useRef({ onPageChange, onLocatorChange, onResumeMismatch, onZoomChange, onDisplayModeChange, onTextLayerStateChange })
  callbacksRef.current = { onPageChange, onLocatorChange, onResumeMismatch, onZoomChange, onDisplayModeChange, onTextLayerStateChange }

  const handlePageTextExtracted = useCallback((pageIndex: number, hasText: boolean, text: string) => {
    const saved = initialLocatorRef.current
    if (saved && !initialMismatchRef.current && !initialQuoteCheckedRef.current && pageIndex === saved.pageIndex) {
      initialQuoteCheckedRef.current = true
      const expected = saved.quote?.exact?.replace(/\s+/gu, ' ').trim()
      if (hasText && expected) {
        const actual = text.replace(/\s+/gu, ' ').trim()
        if (!actual.includes(expected)) {
          initialMismatchRef.current = true
          setPageTextPresence(prev => {
            if (prev.get(pageIndex) === hasText) return prev
            const next = new Map(prev)
            next.set(pageIndex, hasText)
            return next
          })
          callbacksRef.current.onResumeMismatch?.({
            reason: 'quote-mismatch',
            savedLocator: saved,
            pageCount,
          })
          return
        }
      }
    }
    if (updateBoundedPageTextSample(pageTextSamplesRef.current, pageIndex, text)) {
      setTextSampleVersion(v => v + 1)
    }
    setPageTextPresence(prev => {
      if (prev.get(pageIndex) === hasText) return prev
      const next = new Map(prev)
      next.set(pageIndex, hasText)
      return next
    })
  }, [pageCount])

  // Reset per-document state & probe initial page base size for accurate fit-width sizing.
  useEffect(() => {
    measuredSizesRef.current = new Map()
    pageTextSamplesRef.current = new Map()
    lastReportedLocatorKeyRef.current = null
    initialQuoteCheckedRef.current = false
    setMeasuredVersion(v => v + 1)
    setTextSampleVersion(v => v + 1)
    setPageTextPresence(new Map())
    setDefaultPageSize({ width: PDF_DEFAULT_PAGE_WIDTH, height: PDF_DEFAULT_PAGE_HEIGHT })
    const savedInitial = initialLocatorRef.current
    const outOfRange = Boolean(savedInitial && pageCount > 0 && (savedInitial.pageIndex < 0 || savedInitial.pageIndex >= pageCount))
    initialMismatchRef.current = outOfRange
    const startPage = outOfRange ? 0 : clampPdfPageIndex(resolvedInitialPage, pageCount)
    const startY = outOfRange ? 0 : (savedInitial?.y ?? 0)
    setCurrentPageIndex(startPage)
    setCurrentNormalizedY(startY)
    setVisibleContinuousPages(pageCount > 0 ? [startPage] : [])
    setPageInput(pageCount > 0 ? String(startPage + 1) : '')
    setPageInputError(null)
    pendingScrollTargetRef.current = startPage > 0 || startY > 0
      ? buildPdfProgressLocator(startPage, { y: startY > 0 ? startY : undefined })
      : null
    if (outOfRange && savedInitial) {
      callbacksRef.current.onResumeMismatch?.({
        reason: 'page-out-of-range',
        savedLocator: savedInitial,
        pageCount,
      })
    }

    if (!document || pageCount <= 0) {
      setController(null)
      return
    }

    let cancelled = false
    const cfg = configRef.current
    const next = new PdfPageRenderController(document, {
      scale: cfg.effectiveScale,
      devicePixelRatio: cfg.effectiveDpr,
      overscan: cfg.overscan,
      maxCachedPages: cfg.maxCachedPages,
      maxCachedBytes: cfg.maxCachedBytes,
    })
    const unsubscribe = next.subscribe(() => {
      let sizeChanged = false
      for (const pageIndex of next.getStats().renderedPages) {
        const st = next.getPageState(pageIndex)
        if (st.status === 'rendered' && st.scale && st.cssWidth && st.cssHeight) {
          const baseWidth = Math.round((st.cssWidth / st.scale) * 100) / 100
          const baseHeight = Math.round((st.cssHeight / st.scale) * 100) / 100
          const prev = measuredSizesRef.current.get(pageIndex)
          if (!prev || Math.abs(prev.width - baseWidth) > 0.5 || Math.abs(prev.height - baseHeight) > 0.5) {
            measuredSizesRef.current.set(pageIndex, { width: baseWidth, height: baseHeight })
            sizeChanged = true
          }
        }
      }
      if (sizeChanged) setMeasuredVersion(v => v + 1)
      setRenderRevision(v => v + 1)
    })
    setController(next)

    void next.loadPage(startPage).then(initialPage => {
      if (cancelled) return
      const vp = initialPage.getViewport({ scale: 1 })
      if (vp.width > 0 && vp.height > 0) {
        const size = { width: vp.width, height: vp.height }
        measuredSizesRef.current.set(startPage, size)
        setDefaultPageSize(size)
        setMeasuredVersion(v => v + 1)
        if (startPage > 0 || startY > 0) {
          pendingScrollTargetRef.current = buildPdfProgressLocator(startPage, { y: startY > 0 ? startY : undefined })
        }
      }
    }).catch(() => undefined)

    return () => {
      cancelled = true
      unsubscribe()
      next.dispose()
      setController(current => (current === next ? null : current))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [document])

  // Observe scroller dimensions for fit-width and continuous visible range calculations.
  useEffect(() => {
    const node = scrollerRef.current
    if (!node) return
    const measure = () => {
      const width = node.clientWidth > 0 ? node.clientWidth : defaultViewportWidth
      const height = node.clientHeight > 0 ? node.clientHeight : defaultViewportHeight
      setContainerSize(prev => (prev.width === width && prev.height === height ? prev : { width, height }))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [defaultViewportWidth, defaultViewportHeight, pageCount])

  useEffect(() => {
    controller?.setScale(effectiveScale, effectiveDpr)
  }, [controller, effectiveScale, effectiveDpr])

  useEffect(() => {
    if (pageCount > 0) callbacksRef.current.onPageChange?.(currentPageIndex, pageCount)
  }, [currentPageIndex, pageCount])

  useEffect(() => {
    callbacksRef.current.onZoomChange?.(effectiveScale, zoomMode)
  }, [effectiveScale, zoomMode])

  useEffect(() => {
    callbacksRef.current.onDisplayModeChange?.(displayMode)
  }, [displayMode])

  // Sync page input field whenever currentPageIndex changes externally or via scroll/buttons.
  useEffect(() => {
    setPageInput(pageCount > 0 ? String(currentPageIndex + 1) : '')
    setPageInputError(null)
  }, [currentPageIndex, pageCount])

  const activeVisiblePages = useMemo(() => {
    if (pageCount <= 0) return []
    if (displayMode === 'single') return [currentPageIndex]
    return visibleContinuousPages.length > 0 ? visibleContinuousPages : [currentPageIndex]
  }, [pageCount, displayMode, currentPageIndex, visibleContinuousPages])

  const effectiveOverscan = displayMode === 'single' ? 0 : overscan
  const visibleKey = activeVisiblePages.join(',')

  const windowPages = useMemo(() => {
    if (pageCount <= 0) return []
    return computePdfRenderWindow(pageCount, activeVisiblePages, effectiveOverscan).sort((a, b) => a - b)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageCount, visibleKey, effectiveOverscan])

  useEffect(() => {
    controller?.setWindow(activeVisiblePages, effectiveOverscan)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [controller, visibleKey, effectiveOverscan])

  const buildCurrentLocator = useCallback((pageIndex = currentPageIndex, y = currentNormalizedY): PdfLocator => {
    const pageText = pageTextSamplesRef.current.get(pageIndex)
    const fallbackQuote = !pageText && initialLocatorRef.current?.pageIndex === pageIndex
      ? initialLocatorRef.current.quote
      : undefined
    return buildPdfProgressLocator(pageIndex, {
      y: y > 0 ? y : undefined,
      pageText,
      quote: fallbackQuote,
    })
  }, [currentPageIndex, currentNormalizedY])

  useEffect(() => {
    if (pageCount <= 0 || initialMismatchRef.current) return
    const locator = buildCurrentLocator(currentPageIndex, currentNormalizedY)
    const percentage = calculatePdfReadingPercentage(currentPageIndex, pageCount, currentNormalizedY)
    const key = `${locator.pageIndex}:${locator.y ?? ''}:${locator.quote?.exact ?? ''}:${percentage}`
    if (lastReportedLocatorKeyRef.current === null) {
      lastReportedLocatorKeyRef.current = key
      // Still publish if we started from a non-initial state or once text quote enriches the saved locator.
      if (initialLocatorRef.current &&
        initialLocatorRef.current.pageIndex === locator.pageIndex &&
        (initialLocatorRef.current.y ?? 0) === (locator.y ?? 0) &&
        (initialLocatorRef.current.quote?.exact ?? '') === (locator.quote?.exact ?? '')) {
        return
      }
    } else if (lastReportedLocatorKeyRef.current === key) {
      return
    }
    lastReportedLocatorKeyRef.current = key
    callbacksRef.current.onLocatorChange?.(locator, percentage)
  }, [pageCount, currentPageIndex, currentNormalizedY, textSampleVersion, buildCurrentLocator])

  const scrollToContinuousLocator = useCallback((target: PdfLocator, layout = continuousLayout) => {
    const node = scrollerRef.current
    if (!node || layout.pageCount <= 0) return
    const targetIndex = clampPdfPageIndex(target.pageIndex, layout.pageCount)
    const targetTop = computeContinuousScrollTopForLocator(layout, target)
    suppressScrollTrackingRef.current = true
    node.scrollTop = targetTop
    const { visiblePages } = findVisibleContinuousPages(layout, targetTop, containerSize.height)
    setVisibleContinuousPages(visiblePages.includes(targetIndex) ? visiblePages : [targetIndex, ...visiblePages])
    queueMicrotask(() => { suppressScrollTrackingRef.current = false })
  }, [continuousLayout, containerSize.height])

  // Keep current page & normalized Y aligned after mode switch, initial restore, or container/scale resize.
  useLayoutEffect(() => {
    if (displayMode !== 'continuous' || pageCount <= 0) {
      previousScaleRef.current = effectiveScale
      return
    }
    const scaleChanged = previousScaleRef.current > 0 && previousScaleRef.current !== effectiveScale
    previousScaleRef.current = effectiveScale
    const target = pendingScrollTargetRef.current ?? (
      scaleChanged && (currentPageIndex > 0 || currentNormalizedY > 0)
        ? buildPdfProgressLocator(currentPageIndex, { y: currentNormalizedY > 0 ? currentNormalizedY : undefined })
        : null
    )
    if (!target) return
    pendingScrollTargetRef.current = null
    scrollToContinuousLocator(target, continuousLayout)
  }, [displayMode, pageCount, effectiveScale, currentPageIndex, currentNormalizedY, continuousLayout, scrollToContinuousLocator])

  const goToLocator = useCallback((locator: PdfLocator): boolean => {
    if (pageCount <= 0 || !Number.isSafeInteger(locator.pageIndex) || locator.pageIndex < 0 || locator.pageIndex >= pageCount) {
      return false
    }
    initialMismatchRef.current = false
    const nextY = locator.y !== undefined && Number.isFinite(locator.y) ? locator.y : 0
    setCurrentPageIndex(locator.pageIndex)
    setCurrentNormalizedY(nextY)
    setPageInput(String(locator.pageIndex + 1))
    setPageInputError(null)
    if (displayMode === 'continuous') {
      scrollToContinuousLocator(locator)
    }
    return true
  }, [pageCount, displayMode, scrollToContinuousLocator])

  const goToPage = useCallback((pageIndex: number): boolean => {
    if (pageCount <= 0 || !Number.isSafeInteger(pageIndex) || pageIndex < 0 || pageIndex >= pageCount) {
      return false
    }
    return goToLocator(buildPdfProgressLocator(pageIndex))
  }, [pageCount, goToLocator])

  const nextPage = useCallback(() => goToPage(currentPageIndex + 1), [goToPage, currentPageIndex])
  const previousPage = useCallback(() => goToPage(currentPageIndex - 1), [goToPage, currentPageIndex])

  const setZoomMode = useCallback((mode: PdfZoomMode) => {
    if (displayMode === 'continuous') {
      pendingScrollTargetRef.current = buildPdfProgressLocator(currentPageIndex, {
        y: currentNormalizedY > 0 ? currentNormalizedY : undefined,
      })
    }
    if (mode === 'custom') setCustomScaleState(effectiveScale)
    setZoomModeState(mode)
  }, [displayMode, currentPageIndex, currentNormalizedY, effectiveScale])

  const setCustomScale = useCallback((scale: number) => {
    if (displayMode === 'continuous') {
      pendingScrollTargetRef.current = buildPdfProgressLocator(currentPageIndex, {
        y: currentNormalizedY > 0 ? currentNormalizedY : undefined,
      })
    }
    setCustomScaleState(clampPdfScale(scale))
    setZoomModeState('custom')
  }, [displayMode, currentPageIndex, currentNormalizedY])

  const setDisplayMode = useCallback((mode: PdfDisplayMode) => {
    if (mode === 'continuous') {
      pendingScrollTargetRef.current = buildPdfProgressLocator(currentPageIndex, {
        y: currentNormalizedY > 0 ? currentNormalizedY : undefined,
      })
    }
    setDisplayModeState(mode)
  }, [currentPageIndex, currentNormalizedY])

  const currentHasText = pageTextPresence.get(currentPageIndex)
  const inferredScanned = isScanned ?? (
    pageCount > 0 && pageTextPresence.size >= pageCount && [...pageTextPresence.values()].every(v => !v)
  )

  useEffect(() => {
    if (pageCount <= 0 || currentHasText === undefined) return
    callbacksRef.current.onTextLayerStateChange?.({
      pageIndex: currentPageIndex,
      hasText: currentHasText,
      isScanned: inferredScanned,
    })
  }, [pageCount, currentPageIndex, currentHasText, inferredScanned])

  useImperativeHandle(ref, () => ({
    goToPage,
    goToLocator,
    nextPage,
    previousPage,
    setZoomMode,
    setCustomScale,
    setDisplayMode,
    getCurrentPageIndex: () => currentPageIndex,
    getCurrentLocator: () => buildCurrentLocator(),
    getPageCount: () => pageCount,
    getVisiblePages: () => activeVisiblePages,
    getEffectiveScale: () => effectiveScale,
    getDisplayMode: () => displayMode,
    getZoomMode: () => zoomMode,
    getSelectedText: () => readPdfTextSelection(window.getSelection(), scrollerRef.current),
    getController: () => controller,
  }), [goToPage, goToLocator, nextPage, previousPage, setZoomMode, setCustomScale, setDisplayMode, currentPageIndex, buildCurrentLocator, pageCount, activeVisiblePages, effectiveScale, displayMode, zoomMode, controller])

  const handleScroll = useCallback(() => {
    if (displayMode !== 'continuous' || suppressScrollTrackingRef.current || pageCount <= 0) return
    initialMismatchRef.current = false
    const node = scrollerRef.current
    if (!node) return
    const height = node.clientHeight > 0 ? node.clientHeight : containerSize.height
    const { visiblePages, currentPageIndex: nextCurrent } = findVisibleContinuousPages(
      continuousLayout,
      node.scrollTop,
      height,
    )
    const nextY = extractNormalizedYFromScroll(continuousLayout, nextCurrent, node.scrollTop)
    setVisibleContinuousPages(prev =>
      prev.length === visiblePages.length && prev.every((p, idx) => p === visiblePages[idx]) ? prev : visiblePages,
    )
    setCurrentPageIndex(nextCurrent)
    setCurrentNormalizedY(nextY)
  }, [displayMode, pageCount, containerSize.height, continuousLayout])

  const handlePageSubmit = useCallback((event: FormEvent) => {
    event.preventDefault()
    const parsed = parsePdfPageInput(pageInput, pageCount)
    if (parsed === null) {
      setPageInputError(pageCount > 0
        ? (locale === 'en' ? `Enter a page number between 1 and ${pageCount}.` : `请输入 1 到 ${pageCount} 之间的页码。`)
        : (locale === 'en' ? 'No pages available to jump to.' : '当前没有可跳转的页面。'))
      return
    }
    goToPage(parsed)
  }, [pageInput, pageCount, goToPage, locale])

  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (pageCount <= 0 || isEditableElement(event.target)) return
    if (event.target instanceof Element && event.target.closest('button, a')) return
    if (event.key === 'ArrowRight' || event.key === 'PageDown' || event.key === ' ') {
      event.preventDefault()
      nextPage()
    } else if (event.key === 'ArrowLeft' || event.key === 'PageUp') {
      event.preventDefault()
      previousPage()
    } else if (event.key === 'Home') {
      event.preventDefault()
      goToPage(0)
    } else if (event.key === 'End') {
      event.preventDefault()
      goToPage(pageCount - 1)
    }
  }, [pageCount, nextPage, previousPage, goToPage])

  const presetValue = zoomMode === 'fit-width'
    ? 'fit-width'
    : PDF_ZOOM_PRESETS.find(preset => Math.abs(preset - effectiveScale) < 0.005)?.toString() ?? 'custom'

  const canZoomOut = pageCount > 0 && effectiveScale > MIN_PDF_SCALE + 0.005
  const canZoomIn = pageCount > 0 && effectiveScale < MAX_PDF_SCALE - 0.005

  return (
    <div
      className="pdf-reader"
      role="region"
      aria-label={tr('PDF 阅读', 'PDF reader')}
      data-book-id={bookId}
      data-content-hash={contentHash}
      data-display-mode={displayMode}
      data-zoom-mode={zoomMode}
      onKeyDown={handleKeyDown}
      tabIndex={0}
    >
      <div className="pdf-toolbar" role="toolbar" aria-label={tr('PDF 阅读控制', 'PDF controls')}>
        <div className="pdf-toolbar-group" role="group" aria-label={tr('显示模式', 'Display mode')}>
          <button
            type="button"
            className="pdf-tool-btn"
            aria-pressed={displayMode === 'single'}
            disabled={pageCount <= 0}
            onClick={() => setDisplayMode('single')}
          >
            {tr('单页', 'Single')}
          </button>
          <button
            type="button"
            className="pdf-tool-btn"
            aria-pressed={displayMode === 'continuous'}
            disabled={pageCount <= 0}
            onClick={() => setDisplayMode('continuous')}
          >
            {tr('连续', 'Continuous')}
          </button>
        </div>

        <div className="pdf-toolbar-group" role="group" aria-label={tr('缩放控制', 'Zoom controls')}>
          <button
            type="button"
            className="pdf-tool-btn"
            aria-label={tr('缩小', 'Zoom out')}
            disabled={!canZoomOut}
            onClick={() => setCustomScale(stepPdfZoom(effectiveScale, 'out'))}
          >
            −
          </button>
          <select
            className="pdf-zoom-select"
            aria-label={tr('缩放比例', 'Zoom level')}
            disabled={pageCount <= 0}
            value={presetValue}
            onChange={event => {
              const value = event.target.value
              if (value === 'fit-width') {
                setZoomMode('fit-width')
              } else {
                const parsed = Number(value)
                if (Number.isFinite(parsed)) setCustomScale(parsed)
              }
            }}
          >
            <option value="fit-width">{locale === 'en' ? `Fit width (${formatPdfZoomPercent(effectiveScale)})` : `适合宽度（${formatPdfZoomPercent(effectiveScale)}）`}</option>
            {presetValue === 'custom' && (
              <option value="custom">{formatPdfZoomPercent(effectiveScale)}</option>
            )}
            {PDF_ZOOM_PRESETS.map(preset => (
              <option key={preset} value={String(preset)}>
                {formatPdfZoomPercent(preset)}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="pdf-tool-btn"
            aria-label={tr('放大', 'Zoom in')}
            disabled={!canZoomIn}
            onClick={() => setCustomScale(stepPdfZoom(effectiveScale, 'in'))}
          >
            +
          </button>
          <button
            type="button"
            className="pdf-tool-btn"
            aria-pressed={zoomMode === 'fit-width'}
            disabled={pageCount <= 0}
            onClick={() => setZoomMode('fit-width')}
          >
            {tr('适合宽度', 'Fit width')}
          </button>
        </div>

        <form className="pdf-toolbar-group pdf-page-nav" onSubmit={handlePageSubmit} aria-label={tr('页码导航', 'Page navigation')}>
          <button
            type="button"
            className="pdf-tool-btn"
            aria-label={tr('上一页', 'Previous page')}
            disabled={pageCount <= 0 || currentPageIndex <= 0}
            onClick={() => previousPage()}
          >
            {tr('上一页', 'Prev')}
          </button>
          <label className="pdf-page-input-wrap">
            <span className="pdf-sr-only">{tr('跳转页码', 'Go to page')}</span>
            <input
              type="text"
              inputMode="numeric"
              className="pdf-page-input"
              aria-label={tr('跳转页码', 'Go to page')}
              aria-invalid={pageInputError !== null}
              disabled={pageCount <= 0}
              value={pageInput}
              onChange={event => {
                setPageInput(event.target.value)
                if (pageInputError) setPageInputError(null)
              }}
              onBlur={() => {
                setPageInput(pageCount > 0 ? String(currentPageIndex + 1) : '')
                setPageInputError(null)
              }}
            />
          </label>
          <span className="pdf-page-indicator" role="status" aria-live="polite" data-testid="pdf-page-indicator">
            {pageCount > 0
              ? (locale === 'en' ? `Page ${currentPageIndex + 1} / ${pageCount}` : `第 ${currentPageIndex + 1} / ${pageCount} 页`)
              : (locale === 'en' ? '0 / 0' : '0 / 0 页')}
          </span>
          <button
            type="button"
            className="pdf-tool-btn"
            aria-label={tr('下一页', 'Next page')}
            disabled={pageCount <= 0 || currentPageIndex >= pageCount - 1}
            onClick={() => nextPage()}
          >
            {tr('下一页', 'Next')}
          </button>
        </form>
      </div>

      {pageInputError && (
        <div className="pdf-nav-error" role="alert">
          {pageInputError}
        </div>
      )}

      {pageCount > 0 && (inferredScanned || currentHasText === false) && (
        <div className="pdf-scanned-banner" role="status" data-testid="pdf-scanned-notice">
          {inferredScanned
            ? tr('扫描型 PDF：不包含可选择或可搜索的文字层（不提供 OCR）。', 'Scanned PDF: no selectable or searchable text layer (OCR is not provided).')
            : tr('当前页不包含可选择或可搜索的文字层（不提供 OCR）。', 'This page has no selectable or searchable text layer (OCR is not provided).')}
        </div>
      )}

      <div
        ref={scrollerRef}
        className="pdf-scroller"
        role="region"
        aria-label={tr('PDF 页面视图', 'PDF viewport')}
        onScroll={handleScroll}
      >
        {pageCount <= 0 || !controller || !document ? (
          <div className="pdf-viewport-empty" role="status">{tr('暂无可显示的 PDF 页面。', 'No PDF pages to display.')}</div>
        ) : displayMode === 'single' ? (
          <div className="pdf-viewport pdf-viewport-single" style={{ padding: `${PDF_PAGE_GAP}px` }}>
            {windowPages.map(pageIndex => {
              const base = measuredSizesRef.current.get(pageIndex) ?? defaultPageSize
              return (
                <PdfPageSurface
                  source={document} onNavigate={goToPage}
                  key={pageIndex}
                  pageIndex={pageIndex}
                  scale={effectiveScale}
                  controller={controller}
                  state={controller.getPageState(pageIndex)}
                  width={Math.round(base.width * effectiveScale)}
                  height={Math.round(base.height * effectiveScale)}
                  marks={marks}
                  searchHighlight={searchHighlight}
                  onTextExtracted={handlePageTextExtracted}
                />
              )
            })}
          </div>
        ) : (
          (() => {
            const widest = windowPages.reduce(
              (best, pageIndex) => Math.max(best, continuousLayout.widths[pageIndex] ?? 0),
              0,
            )
            const trackWidth = Math.max(containerSize.width, widest + PDF_PAGE_GAP * 2)
            return (
              <div
                className="pdf-continuous-canvas-track"
                style={{
                  position: 'relative',
                  width: `${trackWidth}px`,
                  height: `${continuousLayout.totalHeight}px`,
                }}
              >
                {windowPages.map(pageIndex => {
                  const pageWidth = continuousLayout.widths[pageIndex]!
                  const left = Math.max(PDF_PAGE_GAP, Math.floor((trackWidth - pageWidth) / 2))
                  return (
                    <PdfPageSurface
                      source={document} onNavigate={goToPage}
                      key={pageIndex}
                      pageIndex={pageIndex}
                      scale={effectiveScale}
                      controller={controller}
                      state={controller.getPageState(pageIndex)}
                      width={pageWidth}
                      height={continuousLayout.heights[pageIndex]!}
                      top={continuousLayout.tops[pageIndex]!}
                      left={left}
                      marks={marks}
                      searchHighlight={searchHighlight}
                      onTextExtracted={handlePageTextExtracted}
                    />
                  )
                })}
              </div>
            )
          })()
        )}
      </div>
    </div>
  )
})
