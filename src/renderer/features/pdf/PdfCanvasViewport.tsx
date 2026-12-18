import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  DEFAULT_PDF_OVERSCAN,
  PdfPageRenderController,
  computePdfRenderWindow,
  type PdfDocumentLike,
  type PdfPageRenderState,
  type PdfViewportLike,
} from './renderer'
import './pdf-view.css'

export interface PdfCanvasViewportProps<V extends PdfViewportLike = PdfViewportLike> {
  readonly document: PdfDocumentLike<V> | null
  readonly scale: number
  readonly visiblePages: readonly number[]
  readonly overscan?: number
  readonly devicePixelRatio?: number
  readonly maxCachedPages?: number
  readonly maxCachedBytes?: number
  readonly defaultPageSize?: { readonly width: number; readonly height: number }
  readonly onControllerReady?: (controller: PdfPageRenderController<V> | null) => void
}

const DEFAULT_PLACEHOLDER = { width: 612, height: 792 }

interface PageSlotProps<V extends PdfViewportLike> {
  readonly pageIndex: number
  readonly controller: PdfPageRenderController<V>
  readonly state: PdfPageRenderState
  readonly fallbackWidth: number
  readonly fallbackHeight: number
}

function PdfCanvasPageSlot<V extends PdfViewportLike>({
  pageIndex, controller, state, fallbackWidth, fallbackHeight,
}: PageSlotProps<V>) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const attachRef = useCallback((node: HTMLCanvasElement | null) => {
    const previous = canvasRef.current
    if (previous && previous !== node) {
      controller.detachCanvas(pageIndex, previous)
    }
    canvasRef.current = node
    if (node) controller.attachCanvas(pageIndex, node)
  }, [controller, pageIndex])

  const width = state.cssWidth ?? fallbackWidth
  const height = state.cssHeight ?? fallbackHeight

  return (
    <section
      className="pdf-page-frame"
      aria-label={`第 ${pageIndex + 1} 页`}
      data-page-index={pageIndex}
      data-render-status={state.status}
      style={{ width: `${width}px`, height: `${height}px` }}
    >
      <canvas ref={attachRef} className="pdf-page-canvas" aria-hidden="true" />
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

export function PdfCanvasViewport<V extends PdfViewportLike = PdfViewportLike>({
  document,
  scale,
  visiblePages,
  overscan = DEFAULT_PDF_OVERSCAN,
  devicePixelRatio,
  maxCachedPages,
  maxCachedBytes,
  defaultPageSize = DEFAULT_PLACEHOLDER,
  onControllerReady,
}: PdfCanvasViewportProps<V>) {
  const effectiveDpr = devicePixelRatio ?? (typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1)
  const [, setRevision] = useState(0)
  const [controller, setController] = useState<PdfPageRenderController<V> | null>(null)

  const initialConfigRef = useRef({ scale, effectiveDpr, overscan, visiblePages, maxCachedPages, maxCachedBytes })
  initialConfigRef.current = { scale, effectiveDpr, overscan, visiblePages, maxCachedPages, maxCachedBytes }
  const readyCallbackRef = useRef(onControllerReady)
  readyCallbackRef.current = onControllerReady

  useEffect(() => {
    if (!document || document.numPages <= 0) {
      setController(null)
      readyCallbackRef.current?.(null)
      return
    }
    const {
      scale: initialScale,
      effectiveDpr: initialDpr,
      overscan: initialOverscan,
      visiblePages: initialVisible,
      maxCachedPages: initialMaxPages,
      maxCachedBytes: initialMaxBytes,
    } = initialConfigRef.current
    const next = new PdfPageRenderController(document, {
      scale: initialScale,
      devicePixelRatio: initialDpr,
      overscan: initialOverscan,
      maxCachedPages: initialMaxPages,
      maxCachedBytes: initialMaxBytes,
    })
    next.setWindow(initialVisible, initialOverscan)
    const unsubscribe = next.subscribe(() => setRevision(v => v + 1))
    setController(next)
    readyCallbackRef.current?.(next)
    return () => {
      unsubscribe()
      next.dispose()
      setController(current => (current === next ? null : current))
      readyCallbackRef.current?.(null)
    }
  }, [document])

  useEffect(() => {
    controller?.setScale(scale, effectiveDpr)
  }, [controller, scale, effectiveDpr])

  const visibleKey = visiblePages.join(',')
  const windowPages = useMemo(() => {
    if (!document) return []
    return computePdfRenderWindow(document.numPages, visiblePages, overscan).sort((a, b) => a - b)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [document, visibleKey, overscan])

  useEffect(() => {
    controller?.setWindow(visiblePages, overscan)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [controller, visibleKey, overscan])

  if (!document || document.numPages <= 0) {
    return (
      <div className="pdf-viewport" role="region" aria-label="PDF 页面视图">
        <div className="pdf-viewport-empty" role="status">暂无可显示的 PDF 页面。</div>
      </div>
    )
  }

  if (windowPages.length === 0) {
    return (
      <div className="pdf-viewport" role="region" aria-label="PDF 页面视图">
        <div className="pdf-viewport-empty" role="status">当前视口没有可显示的页面。</div>
      </div>
    )
  }

  const fallbackWidth = Math.round(defaultPageSize.width * scale)
  const fallbackHeight = Math.round(defaultPageSize.height * scale)

  return (
    <div className="pdf-viewport" role="region" aria-label="PDF 页面视图">
      {controller && windowPages.map(pageIndex => (
        <PdfCanvasPageSlot
          key={pageIndex}
          pageIndex={pageIndex}
          controller={controller}
          state={controller.getPageState(pageIndex)}
          fallbackWidth={fallbackWidth}
          fallbackHeight={fallbackHeight}
        />
      ))}
    </div>
  )
}
