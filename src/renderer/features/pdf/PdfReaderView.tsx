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
  getContinuousPageTop,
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

export interface PdfReaderViewHandle {
  goToPage(pageIndex: number): boolean
  nextPage(): boolean
  previousPage(): boolean
  setZoomMode(mode: PdfZoomMode): void
  setCustomScale(scale: number): void
  setDisplayMode(mode: PdfDisplayMode): void
  getCurrentPageIndex(): number
  getEffectiveScale(): number
  getDisplayMode(): PdfDisplayMode
  getZoomMode(): PdfZoomMode
  getSelectedText(): PdfTextSelectionSnapshot | null
  getController(): PdfPageRenderController | null
}

export interface PdfReaderViewProps<V extends PdfViewportLike = PdfViewportLike> {
  readonly document: PdfDocumentLike<V> | null
  readonly initialPageIndex?: number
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
  readonly onZoomChange?: (scale: number, zoomMode: PdfZoomMode) => void
  readonly onDisplayModeChange?: (displayMode: PdfDisplayMode) => void
  readonly onTextLayerStateChange?: (state: { readonly pageIndex: number; readonly hasText: boolean; readonly isScanned: boolean }) => void
}

interface PageSurfaceProps<V extends PdfViewportLike> {
  readonly pageIndex: number
  readonly scale: number
  readonly controller: PdfPageRenderController<V>
  readonly state: PdfPageRenderState
  readonly width: number
  readonly height: number
  readonly top?: number
  readonly left?: number
  readonly onTextExtracted?: (pageIndex: number, hasText: boolean) => void
}

function PdfPageSurface<V extends PdfViewportLike>({
  pageIndex, scale, controller, state, width, height, top, left, onTextExtracted,
}: PageSurfaceProps<V>) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const [textExtraction, setTextExtraction] = useState<PdfPageTextExtraction | null>(null)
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
        extractedCallbackRef.current?.(pageIndex, extracted.hasText)
      })
      .catch(() => {
        if (!stale) setTextExtraction(null)
      })
    return () => { stale = true }
  }, [controller, pageIndex, scale])

  const renderedWidth = state.cssWidth ?? width
  const renderedHeight = state.cssHeight ?? height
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
      aria-label={`第 ${pageIndex + 1} 页`}
      data-page-index={pageIndex}
      data-render-status={state.status}
      data-has-text={textExtraction ? String(textExtraction.hasText) : 'unknown'}
      style={frameStyle}
    >
      <canvas ref={attachRef} className="pdf-page-canvas" aria-hidden="true" />
      <div
        className="pdf-text-layer"
        data-pdf-text-page={pageIndex}
        aria-label={`第 ${pageIndex + 1} 页文字层`}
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
              width: `${run.width}px`,
              height: `${run.height}px`,
              fontSize: `${run.fontSize}px`,
              transform: run.angleDeg ? `rotate(${run.angleDeg}deg)` : undefined,
            }}
          >
            {run.text}
          </span>
        ))}
      </div>
      {state.status === 'rendering' && (
        <div className="pdf-page-status" role="status">
          正在渲染第 {pageIndex + 1} 页…
        </div>
      )}
      {state.status === 'error' && (
        <div className="pdf-page-status pdf-page-status-error" role="alert">
          <span>{state.error?.message ?? '页面渲染失败，请重试。'}</span>
          <button
            type="button"
            className="pdf-page-retry"
            onClick={() => controller.retryPage(pageIndex)}
          >
            重试第 {pageIndex + 1} 页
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
  initialPageIndex = 0,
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
  onZoomChange,
  onDisplayModeChange,
  onTextLayerStateChange,
}, ref) {
  const pageCount = document && Number.isSafeInteger(document.numPages) && document.numPages > 0 ? document.numPages : 0
  const effectiveDpr = devicePixelRatio ?? (typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1)

  const [displayMode, setDisplayModeState] = useState<PdfDisplayMode>(initialDisplayMode)
  const [zoomMode, setZoomModeState] = useState<PdfZoomMode>(initialZoomMode)
  const [customScale, setCustomScaleState] = useState<number>(() => clampPdfScale(initialScale))
  const [currentPageIndex, setCurrentPageIndex] = useState<number>(() => clampPdfPageIndex(initialPageIndex, pageCount))
  const [visibleContinuousPages, setVisibleContinuousPages] = useState<number[]>(() =>
    pageCount > 0 ? [clampPdfPageIndex(initialPageIndex, pageCount)] : [],
  )
  const [pageInput, setPageInput] = useState<string>(() => (pageCount > 0 ? String(clampPdfPageIndex(initialPageIndex, pageCount) + 1) : ''))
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

  const [, setRenderRevision] = useState(0)
  const [controller, setController] = useState<PdfPageRenderController | null>(null)
  const scrollerRef = useRef<HTMLDivElement | null>(null)
  const pendingScrollPageRef = useRef<number | null>(null)
  const suppressScrollTrackingRef = useRef(false)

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
  const callbacksRef = useRef({ onPageChange, onZoomChange, onDisplayModeChange, onTextLayerStateChange })
  callbacksRef.current = { onPageChange, onZoomChange, onDisplayModeChange, onTextLayerStateChange }

  const handlePageTextExtracted = useCallback((pageIndex: number, hasText: boolean) => {
    setPageTextPresence(prev => {
      if (prev.get(pageIndex) === hasText) return prev
      const next = new Map(prev)
      next.set(pageIndex, hasText)
      return next
    })
  }, [])

  // Reset per-document state & probe initial page base size for accurate fit-width sizing.
  useEffect(() => {
    measuredSizesRef.current = new Map()
    setMeasuredVersion(v => v + 1)
    setPageTextPresence(new Map())
    setDefaultPageSize({ width: PDF_DEFAULT_PAGE_WIDTH, height: PDF_DEFAULT_PAGE_HEIGHT })
    const startPage = clampPdfPageIndex(initialPageIndex, pageCount)
    setCurrentPageIndex(startPage)
    setVisibleContinuousPages(pageCount > 0 ? [startPage] : [])
    setPageInput(pageCount > 0 ? String(startPage + 1) : '')
    setPageInputError(null)
    pendingScrollPageRef.current = startPage > 0 ? startPage : null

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

  const scrollToContinuousPage = useCallback((targetIndex: number, layout = continuousLayout) => {
    const node = scrollerRef.current
    if (!node || layout.pageCount <= 0) return
    const targetTop = getContinuousPageTop(layout, targetIndex)
    suppressScrollTrackingRef.current = true
    node.scrollTop = targetTop
    const { visiblePages } = findVisibleContinuousPages(layout, targetTop, containerSize.height)
    setVisibleContinuousPages(visiblePages.includes(targetIndex) ? visiblePages : [targetIndex, ...visiblePages])
    queueMicrotask(() => { suppressScrollTrackingRef.current = false })
  }, [continuousLayout, containerSize.height])

  // Keep current page aligned after mode switch, initial page jump, or zoom change in continuous mode.
  useLayoutEffect(() => {
    if (displayMode !== 'continuous' || pageCount <= 0) return
    const target = pendingScrollPageRef.current
    if (target === null) return
    pendingScrollPageRef.current = null
    scrollToContinuousPage(target, continuousLayout)
  }, [displayMode, pageCount, continuousLayout, scrollToContinuousPage])

  const goToPage = useCallback((pageIndex: number): boolean => {
    if (pageCount <= 0 || !Number.isSafeInteger(pageIndex) || pageIndex < 0 || pageIndex >= pageCount) {
      return false
    }
    setCurrentPageIndex(pageIndex)
    setPageInput(String(pageIndex + 1))
    setPageInputError(null)
    if (displayMode === 'continuous') {
      scrollToContinuousPage(pageIndex)
    }
    return true
  }, [pageCount, displayMode, scrollToContinuousPage])

  const nextPage = useCallback(() => goToPage(currentPageIndex + 1), [goToPage, currentPageIndex])
  const previousPage = useCallback(() => goToPage(currentPageIndex - 1), [goToPage, currentPageIndex])

  const setZoomMode = useCallback((mode: PdfZoomMode) => {
    if (displayMode === 'continuous') pendingScrollPageRef.current = currentPageIndex
    if (mode === 'custom') setCustomScaleState(effectiveScale)
    setZoomModeState(mode)
  }, [displayMode, currentPageIndex, effectiveScale])

  const setCustomScale = useCallback((scale: number) => {
    if (displayMode === 'continuous') pendingScrollPageRef.current = currentPageIndex
    setCustomScaleState(clampPdfScale(scale))
    setZoomModeState('custom')
  }, [displayMode, currentPageIndex])

  const setDisplayMode = useCallback((mode: PdfDisplayMode) => {
    if (mode === 'continuous') pendingScrollPageRef.current = currentPageIndex
    setDisplayModeState(mode)
  }, [currentPageIndex])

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
    nextPage,
    previousPage,
    setZoomMode,
    setCustomScale,
    setDisplayMode,
    getCurrentPageIndex: () => currentPageIndex,
    getEffectiveScale: () => effectiveScale,
    getDisplayMode: () => displayMode,
    getZoomMode: () => zoomMode,
    getSelectedText: () => readPdfTextSelection(window.getSelection(), scrollerRef.current),
    getController: () => controller,
  }), [goToPage, nextPage, previousPage, setZoomMode, setCustomScale, setDisplayMode, currentPageIndex, effectiveScale, displayMode, zoomMode, controller])

  const handleScroll = useCallback(() => {
    if (displayMode !== 'continuous' || suppressScrollTrackingRef.current || pageCount <= 0) return
    const node = scrollerRef.current
    if (!node) return
    const height = node.clientHeight > 0 ? node.clientHeight : containerSize.height
    const { visiblePages, currentPageIndex: nextCurrent } = findVisibleContinuousPages(
      continuousLayout,
      node.scrollTop,
      height,
    )
    setVisibleContinuousPages(prev =>
      prev.length === visiblePages.length && prev.every((p, idx) => p === visiblePages[idx]) ? prev : visiblePages,
    )
    setCurrentPageIndex(nextCurrent)
  }, [displayMode, pageCount, containerSize.height, continuousLayout])

  const handlePageSubmit = useCallback((event: FormEvent) => {
    event.preventDefault()
    const parsed = parsePdfPageInput(pageInput, pageCount)
    if (parsed === null) {
      setPageInputError(pageCount > 0 ? `请输入 1 到 ${pageCount} 之间的页码。` : '当前没有可跳转的页面。')
      return
    }
    goToPage(parsed)
  }, [pageInput, pageCount, goToPage])

  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (pageCount <= 0 || isEditableElement(event.target)) return
    if (displayMode === 'single') {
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
    }
  }, [pageCount, displayMode, nextPage, previousPage, goToPage])

  const presetValue = zoomMode === 'fit-width'
    ? 'fit-width'
    : PDF_ZOOM_PRESETS.find(preset => Math.abs(preset - effectiveScale) < 0.005)?.toString() ?? 'custom'

  const canZoomOut = pageCount > 0 && effectiveScale > MIN_PDF_SCALE + 0.005
  const canZoomIn = pageCount > 0 && effectiveScale < MAX_PDF_SCALE - 0.005

  return (
    <div
      className="pdf-reader"
      data-display-mode={displayMode}
      data-zoom-mode={zoomMode}
      onKeyDown={handleKeyDown}
      tabIndex={-1}
    >
      <div className="pdf-toolbar" role="toolbar" aria-label="PDF 阅读控制">
        <div className="pdf-toolbar-group" role="group" aria-label="显示模式">
          <button
            type="button"
            className="pdf-tool-btn"
            aria-pressed={displayMode === 'single'}
            disabled={pageCount <= 0}
            onClick={() => setDisplayMode('single')}
          >
            单页
          </button>
          <button
            type="button"
            className="pdf-tool-btn"
            aria-pressed={displayMode === 'continuous'}
            disabled={pageCount <= 0}
            onClick={() => setDisplayMode('continuous')}
          >
            连续
          </button>
        </div>

        <div className="pdf-toolbar-group" role="group" aria-label="缩放控制">
          <button
            type="button"
            className="pdf-tool-btn"
            aria-label="缩小"
            disabled={!canZoomOut}
            onClick={() => setCustomScale(stepPdfZoom(effectiveScale, 'out'))}
          >
            −
          </button>
          <select
            className="pdf-zoom-select"
            aria-label="缩放比例"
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
            <option value="fit-width">适合宽度（{formatPdfZoomPercent(effectiveScale)}）</option>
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
            aria-label="放大"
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
            适合宽度
          </button>
        </div>

        <form className="pdf-toolbar-group pdf-page-nav" onSubmit={handlePageSubmit} aria-label="页码导航">
          <button
            type="button"
            className="pdf-tool-btn"
            aria-label="上一页"
            disabled={pageCount <= 0 || currentPageIndex <= 0}
            onClick={() => previousPage()}
          >
            上一页
          </button>
          <label className="pdf-page-input-wrap">
            <span className="pdf-sr-only">跳转页码</span>
            <input
              type="text"
              inputMode="numeric"
              className="pdf-page-input"
              aria-label="跳转页码"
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
            {pageCount > 0 ? `第 ${currentPageIndex + 1} / ${pageCount} 页` : '0 / 0 页'}
          </span>
          <button
            type="button"
            className="pdf-tool-btn"
            aria-label="下一页"
            disabled={pageCount <= 0 || currentPageIndex >= pageCount - 1}
            onClick={() => nextPage()}
          >
            下一页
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
            ? '扫描型 PDF：不包含可选择或可搜索的文字层（不提供 OCR）。'
            : '当前页不包含可选择或可搜索的文字层（不提供 OCR）。'}
        </div>
      )}

      <div
        ref={scrollerRef}
        className="pdf-scroller"
        role="region"
        aria-label="PDF 页面视图"
        onScroll={handleScroll}
      >
        {pageCount <= 0 || !controller || !document ? (
          <div className="pdf-viewport-empty" role="status">暂无可显示的 PDF 页面。</div>
        ) : displayMode === 'single' ? (
          <div className="pdf-viewport pdf-viewport-single" style={{ padding: `${PDF_PAGE_GAP}px` }}>
            {windowPages.map(pageIndex => {
              const base = measuredSizesRef.current.get(pageIndex) ?? defaultPageSize
              return (
                <PdfPageSurface
                  key={pageIndex}
                  pageIndex={pageIndex}
                  scale={effectiveScale}
                  controller={controller}
                  state={controller.getPageState(pageIndex)}
                  width={Math.round(base.width * effectiveScale)}
                  height={Math.round(base.height * effectiveScale)}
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
                      key={pageIndex}
                      pageIndex={pageIndex}
                      scale={effectiveScale}
                      controller={controller}
                      state={controller.getPageState(pageIndex)}
                      width={pageWidth}
                      height={continuousLayout.heights[pageIndex]!}
                      top={continuousLayout.tops[pageIndex]!}
                      left={left}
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
