import { PdfError, pdfError, type PdfDestinationSource } from '../../../shared/pdf/inspection'
import {
  DEFAULT_PDF_CACHE_MAX_BYTES,
  DEFAULT_PDF_CACHE_MAX_PAGES,
  PdfPageCache,
  estimateCanvasBytes,
  type PdfPageCacheStats,
} from './cache'

export const DEFAULT_PDF_OVERSCAN = 1
export const MIN_PDF_SCALE = 0.25
export const MAX_PDF_SCALE = 5
export const MAX_PDF_CANVAS_PIXELS = 16_000_000
export const DEFAULT_PDF_CONCURRENCY = 2

export interface PdfTextItemLike {
  readonly str: string
  readonly transform?: readonly number[]
  readonly width?: number
  readonly height?: number
  readonly hasEOL?: boolean
  readonly dir?: string
}

export interface PdfTextContentLike {
  readonly items: ReadonlyArray<PdfTextItemLike | { readonly type: string }>
}

export interface PdfViewportLike {
  readonly width: number
  readonly height: number
  readonly scale: number
  readonly rotation: number
  readonly transform?: readonly number[]
}

export interface PdfRenderTaskLike {
  readonly promise: Promise<unknown>
  cancel(): void
}

export interface PdfPageLike<V extends PdfViewportLike = PdfViewportLike> {
  readonly pageNumber: number
  readonly rotate: number
  getViewport(params: { scale: number; rotation?: number }): V
  render(params: {
    canvas: HTMLCanvasElement
    viewport: V
    annotationMode: number
    transform?: number[]
  }): PdfRenderTaskLike
  getTextContent?(): Promise<PdfTextContentLike>
  getAnnotations?(options: { intent: 'display' }): Promise<unknown[]>
  cleanup?(resetStats?: boolean): boolean
}

export interface PdfDocumentLike<V extends PdfViewportLike = PdfViewportLike> {
  getDestination?: PdfDestinationSource['getDestination']
  getPageIndex?: PdfDestinationSource['getPageIndex']
  readonly numPages: number
  getPage(pageNumber: number): Promise<PdfPageLike<V>>
  cleanup?(keepLoadedFonts?: boolean): Promise<unknown>
}

export type PdfPageRenderStatus = 'idle' | 'rendering' | 'rendered' | 'error'

export interface PdfPageRenderState {
  readonly pageIndex: number
  readonly status: PdfPageRenderStatus
  readonly scale: number | null
  readonly cssWidth: number | null
  readonly cssHeight: number | null
  readonly error: PdfError | null
}

export interface PdfRenderStats {
  readonly activePages: readonly number[]
  readonly renderedPages: readonly number[]
  readonly inFlightPages: readonly number[]
  readonly cancelledCount: number
  readonly completedCount: number
}

export interface PdfCanvasDimensions {
  readonly cssWidth: number
  readonly cssHeight: number
  readonly pixelWidth: number
  readonly pixelHeight: number
  readonly outputScale: number
}

export interface PdfPageRenderControllerOptions<V extends PdfViewportLike = PdfViewportLike> {
  readonly scale?: number
  readonly devicePixelRatio?: number
  readonly overscan?: number
  readonly maxConcurrentRenders?: number
  readonly maxCanvasPixels?: number
  readonly maxCachedPages?: number
  readonly maxCachedBytes?: number
  readonly cache?: PdfPageCache<V>
  /** Custom page loader override; defaults to the bounded PdfPageCache. */
  readonly loadPage?: (pageIndex: number) => Promise<PdfPageLike<V>>
}

export function clampPdfScale(scale: number): number {
  if (!Number.isFinite(scale)) return 1
  const clamped = Math.min(MAX_PDF_SCALE, Math.max(MIN_PDF_SCALE, scale))
  return Math.round(clamped * 1000) / 1000
}

function normalizeDpr(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 1
  return Math.min(4, Math.max(0.5, Math.round(value * 100) / 100))
}

function normalizeOverscan(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_PDF_OVERSCAN
  return Math.max(0, Math.floor(value))
}

/**
 * Computes the bounded 0-based page window around currently visible pages,
 * ordered by priority: visible pages first (closest to viewport center), then nearby overscan pages.
 */
export function computePdfRenderWindow(
  pageCount: number,
  visiblePages: readonly number[],
  overscan = DEFAULT_PDF_OVERSCAN,
): number[] {
  if (!Number.isSafeInteger(pageCount) || pageCount <= 0 || visiblePages.length === 0) return []
  const radius = normalizeOverscan(overscan)
  const visible = new Set<number>()
  for (const page of visiblePages) {
    if (Number.isSafeInteger(page) && page >= 0 && page < pageCount) visible.add(page)
  }
  if (visible.size === 0) return []

  const sortedVisible = [...visible].sort((a, b) => a - b)
  const center = (sortedVisible[0]! + sortedVisible[sortedVisible.length - 1]!) / 2
  const windowSet = new Set<number>()
  for (const page of sortedVisible) {
    const start = Math.max(0, page - radius)
    const end = Math.min(pageCount - 1, page + radius)
    for (let i = start; i <= end; i += 1) windowSet.add(i)
  }

  const distanceToVisible = (page: number) => {
    let best = Number.POSITIVE_INFINITY
    for (const v of sortedVisible) {
      const dist = Math.abs(page - v)
      if (dist < best) best = dist
    }
    return best
  }

  return [...windowSet].sort((a, b) => {
    const aVisible = visible.has(a) ? 0 : 1
    const bVisible = visible.has(b) ? 0 : 1
    if (aVisible !== bVisible) return aVisible - bVisible
    if (aVisible === 0) {
      const diff = Math.abs(a - center) - Math.abs(b - center)
      return diff !== 0 ? diff : a - b
    }
    const distDiff = distanceToVisible(a) - distanceToVisible(b)
    if (distDiff !== 0) return distDiff
    const centerDiff = Math.abs(a - center) - Math.abs(b - center)
    return centerDiff !== 0 ? centerDiff : a - b
  })
}

export function computeCanvasDimensions(
  viewport: Pick<PdfViewportLike, 'width' | 'height'>,
  devicePixelRatio = 1,
  maxCanvasPixels = MAX_PDF_CANVAS_PIXELS,
): PdfCanvasDimensions {
  const safeWidth = Number.isFinite(viewport.width) && viewport.width > 0 ? viewport.width : 1
  const safeHeight = Number.isFinite(viewport.height) && viewport.height > 0 ? viewport.height : 1
  const dpr = normalizeDpr(devicePixelRatio)
  const budget = Number.isFinite(maxCanvasPixels) && maxCanvasPixels >= 1 ? maxCanvasPixels : MAX_PDF_CANVAS_PIXELS
  const desiredPixels = safeWidth * safeHeight * dpr * dpr
  const outputScale = desiredPixels > budget
    ? Math.max(0.1, Math.sqrt(budget / (safeWidth * safeHeight)))
    : dpr
  return {
    cssWidth: Math.round(safeWidth * 100) / 100,
    cssHeight: Math.round(safeHeight * 100) / 100,
    pixelWidth: Math.max(1, Math.floor(safeWidth * outputScale)),
    pixelHeight: Math.max(1, Math.floor(safeHeight * outputScale)),
    outputScale,
  }
}

function clearCanvasBackingStore(canvas: HTMLCanvasElement): void {
  canvas.width = 0
  canvas.height = 0
}

interface PageEntry {
  canvas: HTMLCanvasElement | null
  generation: number
  renderedKey: string | null
  activeTask: PdfRenderTaskLike | null
  activePromise: Promise<void> | null
  inFlight: boolean
  cancelRequested: boolean
  state: PdfPageRenderState
}

function idleState(pageIndex: number): PdfPageRenderState {
  return { pageIndex, status: 'idle', scale: null, cssWidth: null, cssHeight: null, error: null }
}

/**
 * Coordinates on-demand canvas rendering around the visible PDF pages.
 * Guarantees that out-of-window pages are never loaded and stale renders
 * (from zoom changes, window shifts, or unmount) are cancelled before drawing.
 */
export class PdfPageRenderController<V extends PdfViewportLike = PdfViewportLike> {
  readonly #doc: PdfDocumentLike<V>
  readonly #cache: PdfPageCache<V>
  readonly #ownsCache: boolean
  readonly #loadPage: (pageIndex: number) => Promise<PdfPageLike<V>>
  readonly #maxConcurrent: number
  readonly #maxCanvasPixels: number
  readonly #entries = new Map<number, PageEntry>()
  readonly #listeners = new Set<() => void>()

  #scale: number
  #devicePixelRatio: number
  #overscan: number
  #visiblePages: number[] = []
  #windowOrder: number[] = []
  #windowSet = new Set<number>()
  #activeCount = 0
  #cancelledCount = 0
  #completedCount = 0
  #disposed = false

  constructor(doc: PdfDocumentLike<V>, options: PdfPageRenderControllerOptions<V> = {}) {
    this.#doc = doc
    this.#ownsCache = !options.cache
    this.#cache = options.cache ?? new PdfPageCache(doc, {
      maxPages: options.maxCachedPages ?? DEFAULT_PDF_CACHE_MAX_PAGES,
      maxBytes: options.maxCachedBytes ?? DEFAULT_PDF_CACHE_MAX_BYTES,
    })
    this.#loadPage = options.loadPage ?? ((pageIndex) => this.#cache.acquire(pageIndex))
    this.#scale = clampPdfScale(options.scale ?? 1)
    this.#devicePixelRatio = normalizeDpr(options.devicePixelRatio ?? 1)
    this.#overscan = normalizeOverscan(options.overscan ?? DEFAULT_PDF_OVERSCAN)
    this.#maxConcurrent = Math.max(1, Math.floor(options.maxConcurrentRenders ?? DEFAULT_PDF_CONCURRENCY))
    this.#maxCanvasPixels = options.maxCanvasPixels ?? MAX_PDF_CANVAS_PIXELS
  }

  get scale(): number { return this.#scale }
  get devicePixelRatio(): number { return this.#devicePixelRatio }
  get overscan(): number { return this.#overscan }
  get disposed(): boolean { return this.#disposed }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => { this.#listeners.delete(listener) }
  }

  getPageState(pageIndex: number): PdfPageRenderState {
    return this.#entries.get(pageIndex)?.state ?? idleState(pageIndex)
  }

  getCacheStats(): PdfPageCacheStats {
    return this.#cache.getStats()
  }

  loadPage(pageIndex: number): Promise<PdfPageLike<V>> {
    if (this.#disposed) return Promise.reject(new PdfError('CANCELLED'))
    return this.#loadPage(pageIndex)
  }

  getStats(): PdfRenderStats {
    const renderedPages: number[] = []
    const inFlightPages: number[] = []
    for (const [pageIndex, entry] of this.#entries) {
      if (entry.state.status === 'rendered') renderedPages.push(pageIndex)
      if (entry.inFlight) inFlightPages.push(pageIndex)
    }
    renderedPages.sort((a, b) => a - b)
    inFlightPages.sort((a, b) => a - b)
    return {
      activePages: [...this.#windowOrder],
      renderedPages,
      inFlightPages,
      cancelledCount: this.#cancelledCount,
      completedCount: this.#completedCount,
    }
  }

  setWindow(visiblePages: readonly number[], overscan = this.#overscan): readonly number[] {
    if (this.#disposed) return []
    const nextOverscan = normalizeOverscan(overscan)
    const nextWindow = computePdfRenderWindow(this.#doc.numPages, visiblePages, nextOverscan)
    const nextSet = new Set(nextWindow)
    const unchanged = nextOverscan === this.#overscan &&
      nextWindow.length === this.#windowOrder.length &&
      nextWindow.every((page, i) => page === this.#windowOrder[i])

    this.#overscan = nextOverscan
    this.#visiblePages = [...visiblePages]
    this.#windowOrder = nextWindow
    this.#windowSet = nextSet

    let changed = !unchanged
    for (const [pageIndex, entry] of this.#entries) {
      if (nextSet.has(pageIndex)) continue
      if (this.#cancelEntry(entry, true)) changed = true
      if (!entry.canvas) this.#entries.delete(pageIndex)
    }
    this.#cache.setPinnedPages(nextWindow)

    if (changed) this.#notify()
    this.#pump()
    return nextWindow
  }

  setScale(scale: number, devicePixelRatio = this.#devicePixelRatio): void {
    if (this.#disposed) return
    const nextScale = clampPdfScale(scale)
    const nextDpr = normalizeDpr(devicePixelRatio)
    if (nextScale === this.#scale && nextDpr === this.#devicePixelRatio) return
    this.#scale = nextScale
    this.#devicePixelRatio = nextDpr

    for (const entry of this.#entries.values()) {
      this.#cancelEntry(entry, false)
    }
    this.#notify()
    this.#pump()
  }

  attachCanvas(pageIndex: number, canvas: HTMLCanvasElement): void {
    if (this.#disposed || !Number.isSafeInteger(pageIndex) || pageIndex < 0 || pageIndex >= this.#doc.numPages) return
    const entry = this.#ensureEntry(pageIndex)
    if (entry.canvas === canvas) {
      this.#pump()
      return
    }
    if (entry.canvas) this.#cancelEntry(entry, true)
    entry.canvas = canvas
    entry.renderedKey = null
    this.#pump()
  }

  detachCanvas(pageIndex: number, canvas?: HTMLCanvasElement): void {
    const entry = this.#entries.get(pageIndex)
    if (!entry) return
    if (canvas && entry.canvas !== canvas) return
    const previousCanvas = entry.canvas
    entry.canvas = null
    const changed = this.#cancelEntry(entry, true)
    if (previousCanvas) clearCanvasBackingStore(previousCanvas)
    if (!this.#windowSet.has(pageIndex)) this.#entries.delete(pageIndex)
    if (changed) this.#notify()
    this.#pump()
  }

  retryPage(pageIndex: number): void {
    if (this.#disposed || !this.#windowSet.has(pageIndex)) return
    const entry = this.#entries.get(pageIndex)
    if (!entry) return
    this.#cancelEntry(entry, false)
    entry.renderedKey = null
    entry.state = idleState(pageIndex)
    this.#notify()
    this.#pump()
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    this.#windowOrder = []
    this.#windowSet.clear()
    this.#visiblePages = []
    for (const entry of this.#entries.values()) {
      const canvas = entry.canvas
      entry.canvas = null
      this.#cancelEntry(entry, true)
      if (canvas) clearCanvasBackingStore(canvas)
    }
    this.#entries.clear()
    this.#listeners.clear()
    if (this.#ownsCache) this.#cache.dispose()
    else this.#cache.setPinnedPages([])
  }

  #renderKey(): string {
    return `${this.#scale}@${this.#devicePixelRatio}`
  }

  #ensureEntry(pageIndex: number): PageEntry {
    let entry = this.#entries.get(pageIndex)
    if (!entry) {
      entry = {
        canvas: null,
        generation: 0,
        renderedKey: null,
        activeTask: null,
        activePromise: null,
        inFlight: false,
        cancelRequested: false,
        state: idleState(pageIndex),
      }
      this.#entries.set(pageIndex, entry)
    }
    return entry
  }

  #cancelEntry(entry: PageEntry, resetCanvas: boolean): boolean {
    const wasActive = entry.inFlight || entry.activeTask !== null
    const hadState = entry.state.status !== 'idle'
    entry.generation += 1
    entry.renderedKey = null
    if (wasActive && !entry.cancelRequested) {
      entry.cancelRequested = true
      this.#cancelledCount += 1
    }
    const task = entry.activeTask
    entry.activeTask = null
    if (task) {
      try { task.cancel() } catch { /* Cancellation of already-settled tasks is ignored. */ }
    }
    if (resetCanvas || entry.state.status === 'error') {
      if (resetCanvas && entry.canvas && !entry.inFlight) clearCanvasBackingStore(entry.canvas)
      if (resetCanvas) this.#cache.clearCanvasAccounting(entry.state.pageIndex)
      entry.state = idleState(entry.state.pageIndex)
    }
    return wasActive || hadState
  }

  #needsRender(pageIndex: number): PageEntry | null {
    const entry = this.#entries.get(pageIndex)
    if (!entry || !entry.canvas || entry.inFlight) return null
    if (entry.state.status === 'error') return null
    if (entry.renderedKey === this.#renderKey() && entry.state.status === 'rendered') return null
    return entry
  }

  #pump(): void {
    if (this.#disposed) return
    while (this.#activeCount < this.#maxConcurrent) {
      let nextPage: number | null = null
      for (const pageIndex of this.#windowOrder) {
        if (this.#needsRender(pageIndex)) {
          nextPage = pageIndex
          break
        }
      }
      if (nextPage === null) return
      const entry = this.#entries.get(nextPage)!
      this.#startRender(nextPage, entry)
    }
  }

  #startRender(pageIndex: number, entry: PageEntry): void {
    const generation = entry.generation
    const targetScale = this.#scale
    const targetDpr = this.#devicePixelRatio
    const targetKey = `${targetScale}@${targetDpr}`
    const targetCanvas = entry.canvas
    if (!targetCanvas) return

    const isStale = () =>
      this.#disposed ||
      entry.generation !== generation ||
      entry.canvas !== targetCanvas ||
      !this.#windowSet.has(pageIndex)

    const previousPromise = entry.activePromise
    entry.inFlight = true
    entry.cancelRequested = false
    this.#activeCount += 1
    entry.state = {
      ...entry.state,
      pageIndex,
      status: 'rendering',
      error: null,
    }
    this.#notify()

    const run = (async () => {
      if (previousPromise) {
        await previousPromise.catch(() => undefined)
      }
      if (isStale()) return

      const page = await this.#loadPage(pageIndex)
      if (isStale()) return

      const viewport = page.getViewport({ scale: targetScale })
      const dimensions = computeCanvasDimensions(viewport, targetDpr, this.#maxCanvasPixels)
      targetCanvas.width = dimensions.pixelWidth
      targetCanvas.height = dimensions.pixelHeight
      targetCanvas.style.width = `${dimensions.cssWidth}px`
      targetCanvas.style.height = `${dimensions.cssHeight}px`

      const transform = dimensions.outputScale === 1
        ? undefined
        : [dimensions.outputScale, 0, 0, dimensions.outputScale, 0, 0]
      // PDF.js AnnotationMode.DISABLE. Only our isolated layer handles links.
      const task = page.render({ canvas: targetCanvas, viewport, transform, annotationMode: 0 })
      entry.activeTask = task

      try {
        await task.promise
      } finally {
        if (entry.activeTask === task) entry.activeTask = null
      }

      if (isStale()) return
      entry.renderedKey = targetKey
      entry.state = {
        pageIndex,
        status: 'rendered',
        scale: targetScale,
        cssWidth: dimensions.cssWidth,
        cssHeight: dimensions.cssHeight,
        error: null,
      }
      this.#cache.recordRenderedCanvas(
        pageIndex,
        estimateCanvasBytes(dimensions.pixelWidth, dimensions.pixelHeight),
        () => {
          if (entry.canvas === targetCanvas && !entry.inFlight) {
            clearCanvasBackingStore(targetCanvas)
            entry.renderedKey = null
            entry.state = idleState(pageIndex)
          }
        },
      )
      this.#completedCount += 1
      this.#notify()
    })()
      .catch(error => {
        if (isStale()) return
        const mapped = pdfError(error)
        if (mapped.code === 'CANCELLED') return
        entry.renderedKey = null
        entry.state = {
          pageIndex,
          status: 'error',
          scale: null,
          cssWidth: entry.state.cssWidth,
          cssHeight: entry.state.cssHeight,
          error: mapped,
        }
        this.#notify()
      })
      .finally(() => {
        if (entry.activePromise === run) entry.activePromise = null
        entry.inFlight = false
        entry.cancelRequested = false
        this.#activeCount = Math.max(0, this.#activeCount - 1)
        if (!this.#disposed && !this.#windowSet.has(pageIndex) && entry.canvas === targetCanvas) {
          clearCanvasBackingStore(targetCanvas)
          this.#cache.clearCanvasAccounting(pageIndex)
        }
        if (!this.#disposed) this.#pump()
      })

    entry.activePromise = run
  }

  #notify(): void {
    if (this.#disposed) return
    for (const listener of this.#listeners) listener()
  }
}
