// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { estimateCanvasBytes, PdfPageCache } from '../../src/renderer/features/pdf/cache'
import { PdfPageRenderController, type PdfDocumentLike, type PdfPageLike } from '../../src/renderer/features/pdf/renderer'

function makeTrackedDocument(numPages: number) {
  const cleanedPages: number[] = []
  const loadedPages: number[] = []
  let docCleanupCalls = 0
  const doc: PdfDocumentLike = {
    numPages,
    getPage: vi.fn(async (pageNumber: number): Promise<PdfPageLike> => {
      loadedPages.push(pageNumber)
      return {
        pageNumber,
        rotate: 0,
        getViewport: ({ scale }) => ({ width: 200 * scale, height: 250 * scale, scale, rotation: 0 }),
        render: () => ({ promise: Promise.resolve(), cancel() {} }),
        cleanup: () => {
          cleanedPages.push(pageNumber)
          return true
        },
      }
    }),
    cleanup: vi.fn(async () => { docCleanupCalls += 1 }),
  }
  return { doc, cleanedPages, loadedPages, getDocCleanupCalls: () => docCleanupCalls }
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve()
}

describe('F21-05 有限 LRU 页面缓存与资源释放', () => {
  it('合并同页并发加载、按 LRU 顺序驱逐超出页数上限的条目并调用 cleanup', async () => {
    const { doc, cleanedPages, loadedPages } = makeTrackedDocument(100)
    const cache = new PdfPageCache(doc, { maxPages: 3, maxBytes: 10_000_000 })

    // 同页并发请求去重
    const [p0a, p0b] = await Promise.all([cache.acquire(0), cache.acquire(0)])
    expect(p0a).toBe(p0b)
    expect(loadedPages).toEqual([1])

    await cache.acquire(1)
    await cache.acquire(2)
    // 命中第 0 页使其成为最近使用，最久未使用变为第 1 页
    await cache.acquire(0)
    expect(cache.getStats().hits).toBe(1)

    await cache.acquire(3)
    expect(cache.has(1)).toBe(false)
    expect(cache.has(0)).toBe(true)
    expect(cache.has(2)).toBe(true)
    expect(cache.has(3)).toBe(true)
    expect(cleanedPages).toEqual([2])
    expect(cache.getStats()).toMatchObject({
      pageCount: 3,
      peakPageCount: 3,
      evictions: 1,
      cleanupCount: 1,
    })

    cache.dispose()
    expect(cache.getStats()).toMatchObject({ pageCount: 0, estimatedBytes: 0 })
    expect(cleanedPages.sort((a, b) => a - b)).toEqual([1, 2, 3, 4])
  })

  it('按估算位图字节预算驱逐旧页画布并尊重 pinned 当前窗口保护', async () => {
    const { doc, cleanedPages } = makeTrackedDocument(50)
    const perPageBytes = estimateCanvasBytes(500, 500) // 1,000,000 bytes
    const cache = new PdfPageCache(doc, { maxPages: 10, maxBytes: perPageBytes * 2 })
    const released: number[] = []

    cache.setPinnedPages([0])
    for (const pageIndex of [0, 1, 2]) {
      await cache.acquire(pageIndex)
      cache.recordRenderedCanvas(pageIndex, perPageBytes, () => { released.push(pageIndex) })
    }

    // 第 0 页被 pinned 保护，第 1 页因超过 2 MiB 预算被优先驱逐
    expect(cache.has(0)).toBe(true)
    expect(cache.has(1)).toBe(false)
    expect(cache.has(2)).toBe(true)
    expect(released).toEqual([1])
    expect(cleanedPages).toEqual([2])
    expect(cache.getStats().estimatedBytes).toBe(perPageBytes * 2)

    // 取消 pin 第 0 页并加载第 3 页，第 0 页按 LRU 被回收
    cache.setPinnedPages([3])
    await cache.acquire(3)
    cache.recordRenderedCanvas(3, perPageBytes, () => { released.push(3) })
    expect(cache.has(0)).toBe(false)
    expect(cache.has(2)).toBe(true)
    expect(cache.has(3)).toBe(true)
    expect(cache.getStats().peakEstimatedBytes).toBeLessThanOrEqual(perPageBytes * 2)
    cache.dispose()
  })

  it('dispose 时释放全部页与文档缓存，加载中途销毁的页立即清理并抛出 CANCELLED', async () => {
    let resolveSlow!: (page: PdfPageLike) => void
    const slowCleanup = vi.fn(() => true)
    const docCleanup = vi.fn(async () => undefined)
    const doc: PdfDocumentLike = {
      numPages: 10,
      getPage: vi.fn(() => new Promise<PdfPageLike>(res => { resolveSlow = res })),
      cleanup: docCleanup,
    }
    const cache = new PdfPageCache(doc, { maxPages: 4 })
    const pending = cache.acquire(0)
    cache.dispose()
    expect(docCleanup).toHaveBeenCalledWith(false)

    resolveSlow({
      pageNumber: 1,
      rotate: 0,
      getViewport: ({ scale }) => ({ width: 100 * scale, height: 100 * scale, scale, rotation: 0 }),
      render: () => ({ promise: Promise.resolve(), cancel() {} }),
      cleanup: slowCleanup,
    })

    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(slowCleanup).toHaveBeenCalledWith(true)
    await expect(cache.acquire(1)).rejects.toMatchObject({ code: 'CANCELLED' })
  })

  it('千页文档连续翻页结合 PdfPageRenderController 严格控制在页数与字节上限内，回看邻页命中缓存', async () => {
    const { doc, loadedPages, getDocCleanupCalls } = makeTrackedDocument(1000)
    const maxCachedPages = 6
    const maxCachedBytes = 2 * 1024 * 1024
    const controller = new PdfPageRenderController(doc, {
      scale: 1,
      devicePixelRatio: 1,
      overscan: 1,
      maxConcurrentRenders: 3,
      maxCachedPages,
      maxCachedBytes,
    })

    const canvases = new Map<number, HTMLCanvasElement>()
    const ensureWindow = (center: number) => {
      const indices = [center - 1, center, center + 1].filter(i => i >= 0 && i < 1000)
      for (const index of indices) {
        let canvas = canvases.get(index)
        if (!canvas) {
          canvas = document.createElement('canvas')
          canvases.set(index, canvas)
        }
        controller.attachCanvas(index, canvas)
      }
      controller.setWindow([center], 1)
    }

    // 遍历 1,000 页中的 40 个窗口（含跳页）
    for (let step = 0; step < 40; step += 1) {
      const center = (step * 25) % 1000
      ensureWindow(center)
      await flushMicrotasks(12)
      const cacheStats = controller.getCacheStats()
      expect(cacheStats.pageCount).toBeLessThanOrEqual(maxCachedPages)
      expect(cacheStats.estimatedBytes).toBeLessThanOrEqual(maxCachedBytes)
    }

    const statsAfterWalk = controller.getCacheStats()
    expect(statsAfterWalk.peakPageCount).toBeLessThanOrEqual(maxCachedPages)
    expect(statsAfterWalk.peakEstimatedBytes).toBeLessThanOrEqual(maxCachedBytes)
    expect(statsAfterWalk.evictions).toBeGreaterThanOrEqual(30)
    expect(statsAfterWalk.cleanupCount).toBeGreaterThanOrEqual(statsAfterWalk.evictions)

    // 紧邻回看缓存中的页面应命中缓存，不增加 getPage 调用
    const loadsBeforeRevisit = loadedPages.length
    const cachedPage = statsAfterWalk.cachedPages[0]!
    ensureWindow(cachedPage)
    await flushMicrotasks(12)
    expect(controller.getCacheStats().hits).toBeGreaterThan(0)
    expect(loadedPages.length).toBeLessThanOrEqual(loadsBeforeRevisit + 2)

    controller.dispose()
    expect(controller.getCacheStats()).toMatchObject({ pageCount: 0, estimatedBytes: 0 })
    expect(getDocCleanupCalls()).toBeGreaterThanOrEqual(1)
  })
})
