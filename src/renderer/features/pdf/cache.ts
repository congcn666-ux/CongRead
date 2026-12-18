import { PdfError } from '../../../shared/pdf/inspection'
import type { PdfDocumentLike, PdfPageLike, PdfViewportLike } from './renderer'

export const DEFAULT_PDF_CACHE_MAX_PAGES = 12
export const DEFAULT_PDF_CACHE_MAX_BYTES = 64 * 1024 * 1024

export interface PdfPageCacheOptions {
  readonly maxPages?: number
  readonly maxBytes?: number
}

export interface PdfPageCacheStats {
  readonly cachedPages: readonly number[]
  readonly pageCount: number
  readonly maxPages: number
  readonly estimatedBytes: number
  readonly maxBytes: number
  readonly peakPageCount: number
  readonly peakEstimatedBytes: number
  readonly hits: number
  readonly misses: number
  readonly evictions: number
  readonly cleanupCount: number
}

interface CacheEntry<V extends PdfViewportLike> {
  readonly pageIndex: number
  readonly page: PdfPageLike<V>
  bytes: number
  releaseCanvas: (() => void) | null
}

export function estimateCanvasBytes(pixelWidth: number, pixelHeight: number): number {
  if (!Number.isFinite(pixelWidth) || !Number.isFinite(pixelHeight) || pixelWidth <= 0 || pixelHeight <= 0) return 0
  return Math.floor(pixelWidth) * Math.floor(pixelHeight) * 4
}

function normalizeLimit(value: number | undefined, fallback: number, minimum: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return Math.max(minimum, Math.floor(value))
}

/**
 * Bounded LRU cache for PDF.js page proxies and rendered canvas byte budgets.
 * Evicted pages release their canvas backing store and call page.cleanup(true)
 * so large multi-hundred/thousand-page documents keep memory strictly bounded.
 */
export class PdfPageCache<V extends PdfViewportLike = PdfViewportLike> {
  readonly #doc: PdfDocumentLike<V>
  readonly #maxPages: number
  readonly #maxBytes: number
  readonly #entries = new Map<number, CacheEntry<V>>()
  readonly #inFlight = new Map<number, Promise<PdfPageLike<V>>>()
  readonly #pinned = new Set<number>()

  #estimatedBytes = 0
  #peakPageCount = 0
  #peakEstimatedBytes = 0
  #hits = 0
  #misses = 0
  #evictions = 0
  #cleanupCount = 0
  #disposed = false

  constructor(doc: PdfDocumentLike<V>, options: PdfPageCacheOptions = {}) {
    this.#doc = doc
    this.#maxPages = normalizeLimit(options.maxPages, DEFAULT_PDF_CACHE_MAX_PAGES, 1)
    this.#maxBytes = normalizeLimit(options.maxBytes, DEFAULT_PDF_CACHE_MAX_BYTES, 1)
  }

  get maxPages(): number { return this.#maxPages }
  get maxBytes(): number { return this.#maxBytes }
  get disposed(): boolean { return this.#disposed }

  has(pageIndex: number): boolean {
    return this.#entries.has(pageIndex)
  }

  getStats(): PdfPageCacheStats {
    return {
      cachedPages: [...this.#entries.keys()],
      pageCount: this.#entries.size,
      maxPages: this.#maxPages,
      estimatedBytes: this.#estimatedBytes,
      maxBytes: this.#maxBytes,
      peakPageCount: this.#peakPageCount,
      peakEstimatedBytes: this.#peakEstimatedBytes,
      hits: this.#hits,
      misses: this.#misses,
      evictions: this.#evictions,
      cleanupCount: this.#cleanupCount,
    }
  }

  setPinnedPages(pages: Iterable<number>): void {
    if (this.#disposed) return
    this.#pinned.clear()
    for (const pageIndex of pages) {
      if (Number.isSafeInteger(pageIndex) && pageIndex >= 0 && pageIndex < this.#doc.numPages) {
        this.#pinned.add(pageIndex)
      }
    }
    this.#evictIfNeeded()
  }

  async acquire(pageIndex: number): Promise<PdfPageLike<V>> {
    if (this.#disposed) throw new PdfError('CANCELLED')
    if (!Number.isSafeInteger(pageIndex) || pageIndex < 0 || pageIndex >= this.#doc.numPages) {
      throw new PdfError('INVALID_CONTENT')
    }

    const cached = this.#entries.get(pageIndex)
    if (cached) {
      this.#hits += 1
      this.#touch(cached)
      return cached.page
    }

    const pending = this.#inFlight.get(pageIndex)
    if (pending) return pending

    this.#misses += 1
    const loading = this.#doc.getPage(pageIndex + 1).then(page => {
      this.#inFlight.delete(pageIndex)
      if (this.#disposed) {
        this.#cleanupPage(page)
        throw new PdfError('CANCELLED')
      }
      const existing = this.#entries.get(pageIndex)
      if (existing) {
        this.#touch(existing)
        return existing.page
      }
      const entry: CacheEntry<V> = { pageIndex, page, bytes: 0, releaseCanvas: null }
      this.#entries.set(pageIndex, entry)
      this.#evictIfNeeded(pageIndex)
      this.#recordPeaks()
      return page
    }, error => {
      this.#inFlight.delete(pageIndex)
      throw error
    })

    this.#inFlight.set(pageIndex, loading)
    return loading
  }

  recordRenderedCanvas(pageIndex: number, bytes: number, releaseCanvas?: (() => void) | null): void {
    if (this.#disposed) return
    const entry = this.#entries.get(pageIndex)
    if (!entry) return
    const safeBytes = Number.isFinite(bytes) && bytes > 0 ? Math.floor(bytes) : 0
    this.#estimatedBytes += safeBytes - entry.bytes
    entry.bytes = safeBytes
    entry.releaseCanvas = releaseCanvas ?? null
    this.#touch(entry)
    this.#evictIfNeeded(pageIndex)
    this.#recordPeaks()
  }

  clearCanvasAccounting(pageIndex: number): void {
    const entry = this.#entries.get(pageIndex)
    if (!entry) return
    if (entry.bytes > 0) {
      this.#estimatedBytes = Math.max(0, this.#estimatedBytes - entry.bytes)
      entry.bytes = 0
    }
    entry.releaseCanvas = null
  }

  release(pageIndex: number): boolean {
    const entry = this.#entries.get(pageIndex)
    if (!entry) return false
    this.#evictEntry(entry, false)
    return true
  }

  clear(includePinned = false): void {
    if (this.#disposed) return
    for (const entry of [...this.#entries.values()]) {
      if (!includePinned && this.#pinned.has(entry.pageIndex)) continue
      this.#evictEntry(entry, true)
    }
    if (this.#entries.size === 0) {
      void this.#doc.cleanup?.(false).catch(() => undefined)
    }
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    this.#pinned.clear()
    for (const entry of [...this.#entries.values()]) {
      this.#evictEntry(entry, false)
    }
    this.#entries.clear()
    this.#inFlight.clear()
    this.#estimatedBytes = 0
    void this.#doc.cleanup?.(false).catch(() => undefined)
  }

  #touch(entry: CacheEntry<V>): void {
    this.#entries.delete(entry.pageIndex)
    this.#entries.set(entry.pageIndex, entry)
  }

  #evictIfNeeded(protectPageIndex?: number): void {
    if (this.#entries.size <= this.#maxPages && this.#estimatedBytes <= this.#maxBytes) return
    for (const entry of [...this.#entries.values()]) {
      if (this.#entries.size <= this.#maxPages && this.#estimatedBytes <= this.#maxBytes) break
      if (entry.pageIndex === protectPageIndex || this.#pinned.has(entry.pageIndex)) continue
      this.#evictEntry(entry, true)
    }
  }

  #evictEntry(entry: CacheEntry<V>, countAsEviction: boolean): void {
    this.#entries.delete(entry.pageIndex)
    if (entry.bytes > 0) {
      this.#estimatedBytes = Math.max(0, this.#estimatedBytes - entry.bytes)
      entry.bytes = 0
    }
    const releaseCanvas = entry.releaseCanvas
    entry.releaseCanvas = null
    if (releaseCanvas) {
      try { releaseCanvas() } catch { /* Canvas cleanup never interrupts eviction. */ }
    }
    this.#cleanupPage(entry.page)
    if (countAsEviction) this.#evictions += 1
  }

  #cleanupPage(page: PdfPageLike<V>): void {
    if (typeof page.cleanup !== 'function') return
    try {
      page.cleanup(true)
      this.#cleanupCount += 1
    } catch { /* Individual page cleanup failures never block eviction. */ }
  }

  #recordPeaks(): void {
    if (this.#entries.size > this.#peakPageCount) this.#peakPageCount = this.#entries.size
    if (this.#estimatedBytes > this.#peakEstimatedBytes) this.#peakEstimatedBytes = this.#estimatedBytes
  }
}
