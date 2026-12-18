// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import {
  clampPdfScale,
  computeCanvasDimensions,
  computePdfRenderWindow,
  PdfPageRenderController,
  type PdfDocumentLike,
  type PdfPageLike,
  type PdfRenderTaskLike,
} from '../../src/renderer/features/pdf/renderer'

interface DeferredRender {
  readonly pageNumber: number
  readonly scale: number
  readonly canvas: HTMLCanvasElement
  readonly transform?: number[]
  readonly task: PdfRenderTaskLike
  readonly cancelled: () => boolean
  resolve: () => void
  reject: (error: unknown) => void
}

function createDeferredRender(
  pageNumber: number,
  scale: number,
  canvas: HTMLCanvasElement,
  transform?: number[],
): DeferredRender {
  let resolve!: () => void
  let reject!: (error: unknown) => void
  let isCancelled = false
  const promise = new Promise<void>((res, rej) => {
    resolve = res
    reject = rej
  })
  const task: PdfRenderTaskLike = {
    promise,
    cancel() {
      if (isCancelled) return
      isCancelled = true
      reject(Object.assign(new Error('Rendering cancelled'), { name: 'RenderingCancelledException' }))
    },
  }
  return { pageNumber, scale, canvas, transform, task, cancelled: () => isCancelled, resolve, reject }
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve()
  }
}

describe('F21-04 可见页窗口、缩放与画布尺寸计算', () => {
  it('只计算可见页及邻近缓冲页，优先渲染可见页并严格限制在总页数范围内', () => {
    expect(computePdfRenderWindow(1000, [499], 1)).toEqual([499, 498, 500])
    expect(computePdfRenderWindow(1000, [0], 2)).toEqual([0, 1, 2])
    expect(computePdfRenderWindow(1000, [999], 2)).toEqual([999, 998, 997])
    expect(computePdfRenderWindow(10, [3, 4], 1)).toEqual([3, 4, 2, 5])
    expect(computePdfRenderWindow(10, [5], 0)).toEqual([5])
    expect(computePdfRenderWindow(10, [-1, 10, 1.5], 1)).toEqual([])
    expect(computePdfRenderWindow(0, [0], 1)).toEqual([])
  })

  it('规范化缩放倍率并在超像素预算时下调 outputScale 防止画布 OOM', () => {
    expect(clampPdfScale(0.1)).toBe(0.25)
    expect(clampPdfScale(9)).toBe(5)
    expect(clampPdfScale(Number.NaN)).toBe(1)
    expect(clampPdfScale(1.25)).toBe(1.25)

    expect(computeCanvasDimensions({ width: 180, height: 100 }, 1)).toEqual({
      cssWidth: 180, cssHeight: 100, pixelWidth: 180, pixelHeight: 100, outputScale: 1,
    })
    expect(computeCanvasDimensions({ width: 180, height: 100 }, 2)).toEqual({
      cssWidth: 180, cssHeight: 100, pixelWidth: 360, pixelHeight: 200, outputScale: 2,
    })

    const capped = computeCanvasDimensions({ width: 3000, height: 4000 }, 2, 16_000_000)
    expect(capped.pixelWidth * capped.pixelHeight).toBeLessThanOrEqual(16_000_000)
    expect(capped.outputScale).toBeLessThan(2)
  })
})

describe('F21-04 按需页面画布渲染与过期任务取消', () => {
  it('千页文档仅加载可见页及邻近页，按可见优先顺序调度并遵守并发上限', async () => {
    const requestedPages: number[] = []
    const renders: DeferredRender[] = []
    let activeNow = 0
    let maxObservedActive = 0

    const doc: PdfDocumentLike = {
      numPages: 1000,
      getPage: vi.fn(async (pageNumber: number): Promise<PdfPageLike> => {
        requestedPages.push(pageNumber)
        return {
          pageNumber,
          rotate: 0,
          getViewport: ({ scale }) => ({ width: 200 * scale, height: 300 * scale, scale, rotation: 0 }),
          render: ({ canvas, viewport, transform }) => {
            activeNow += 1
            maxObservedActive = Math.max(maxObservedActive, activeNow)
            const deferred = createDeferredRender(pageNumber, viewport.scale, canvas, transform)
            deferred.task.promise.finally(() => { activeNow -= 1 }).catch(() => undefined)
            renders.push(deferred)
            return deferred.task
          },
        }
      }),
    }

    const controller = new PdfPageRenderController(doc, { scale: 1, overscan: 1, maxConcurrentRenders: 2 })
    const canvases = new Map<number, HTMLCanvasElement>()
    for (const pageIndex of [498, 499, 500]) {
      const canvas = document.createElement('canvas')
      canvases.set(pageIndex, canvas)
      controller.attachCanvas(pageIndex, canvas)
    }

    controller.setWindow([499], 1)
    await flushMicrotasks()

    expect(maxObservedActive).toBe(2)
    expect(renders.map(item => item.pageNumber)).toEqual([500, 499])
    expect(requestedPages).toEqual([500, 499])

    renders[0]!.resolve()
    await flushMicrotasks()
    expect(renders.map(item => item.pageNumber)).toEqual([500, 499, 501])

    renders[1]!.resolve()
    renders[2]!.resolve()
    await flushMicrotasks()

    expect(requestedPages.sort((a, b) => a - b)).toEqual([499, 500, 501])
    expect(controller.getStats()).toMatchObject({
      activePages: [499, 498, 500],
      renderedPages: [498, 499, 500],
      inFlightPages: [],
      cancelledCount: 0,
      completedCount: 3,
    })
    controller.dispose()
  })

  it('连续缩放时立即取消过期渲染、跳过中间倍率且绝不在同一画布并发 render', async () => {
    const renders: DeferredRender[] = []
    let concurrentOnSameCanvas = false
    const busyCanvases = new Set<HTMLCanvasElement>()

    const doc: PdfDocumentLike = {
      numPages: 5,
      getPage: vi.fn(async (pageNumber: number): Promise<PdfPageLike> => ({
        pageNumber,
        rotate: 0,
        getViewport: ({ scale }) => ({ width: 100 * scale, height: 150 * scale, scale, rotation: 0 }),
        render: ({ canvas, viewport, transform }) => {
          if (busyCanvases.has(canvas)) concurrentOnSameCanvas = true
          busyCanvases.add(canvas)
          const deferred = createDeferredRender(pageNumber, viewport.scale, canvas, transform)
          deferred.task.promise.finally(() => busyCanvases.delete(canvas)).catch(() => undefined)
          renders.push(deferred)
          return deferred.task
        },
      })),
    }

    const controller = new PdfPageRenderController(doc, { scale: 1, overscan: 0 })
    const canvas = document.createElement('canvas')
    controller.attachCanvas(0, canvas)
    controller.setWindow([0], 0)
    await flushMicrotasks()

    expect(renders).toHaveLength(1)
    expect(renders[0]!.scale).toBe(1)

    // 缩放连续变化：1 -> 1.5 -> 2.5
    controller.setScale(1.5)
    controller.setScale(2.5)
    expect(renders[0]!.cancelled()).toBe(true)

    await flushMicrotasks()
    expect(concurrentOnSameCanvas).toBe(false)
    // 中间倍率 1.5 被跳过，仅启动最终 2.5 渲染
    expect(renders.map(item => item.scale)).toEqual([1, 2.5])

    renders[1]!.resolve()
    await flushMicrotasks()

    expect(controller.getPageState(0)).toMatchObject({
      status: 'rendered',
      scale: 2.5,
      cssWidth: 250,
      cssHeight: 375,
      error: null,
    })
    expect(canvas.width).toBe(250)
    expect(canvas.height).toBe(375)
    expect(controller.getStats().cancelledCount).toBe(1)
    controller.dispose()
  })

  it('getPage 异步解析前若页面滚出窗口或缩放已变，不触发过期 page.render', async () => {
    const renderSpy = vi.fn()
    let resolvePage!: (page: PdfPageLike) => void
    const doc: PdfDocumentLike = {
      numPages: 10,
      getPage: vi.fn((pageNumber: number) => new Promise<PdfPageLike>(res => {
        resolvePage = res
        void pageNumber
      })),
    }

    const controller = new PdfPageRenderController(doc, { scale: 1, overscan: 0 })
    const canvas = document.createElement('canvas')
    controller.attachCanvas(0, canvas)
    controller.setWindow([0], 0)
    await flushMicrotasks()

    controller.setWindow([5], 0)
    resolvePage({
      pageNumber: 1,
      rotate: 0,
      getViewport: ({ scale }) => ({ width: 100 * scale, height: 100 * scale, scale, rotation: 0 }),
      render: renderSpy,
    })
    await flushMicrotasks()

    expect(renderSpy).not.toHaveBeenCalled()
    expect(controller.getPageState(0).status).toBe('idle')
    expect(controller.getStats().cancelledCount).toBe(1)
    controller.dispose()
  })

  it('窗口平移时复用已渲染页面、取消并清空离开窗口的画布，单页失败可重试且不影响其他页', async () => {
    let failPage2Once = true
    const renderCalls: number[] = []
    const doc: PdfDocumentLike = {
      numPages: 10,
      getPage: vi.fn(async (pageNumber: number): Promise<PdfPageLike> => ({
        pageNumber,
        rotate: 0,
        getViewport: ({ scale }) => ({ width: 120 * scale, height: 160 * scale, scale, rotation: 0 }),
        render: ({ canvas, viewport }) => {
          renderCalls.push(pageNumber)
          if (pageNumber === 2 && failPage2Once) {
            failPage2Once = false
            return {
              promise: Promise.reject(Object.assign(new Error('bad stream at C:\\secret\\doc.pdf'), { name: 'FormatError' })),
              cancel() {},
            }
          }
          void canvas
          void viewport
          return { promise: Promise.resolve(), cancel() {} }
        },
      })),
    }

    const controller = new PdfPageRenderController(doc, { scale: 1, overscan: 1, maxConcurrentRenders: 3 })
    const canvases = [0, 1, 2, 3].map(index => {
      const c = document.createElement('canvas')
      controller.attachCanvas(index, c)
      return c
    })

    controller.setWindow([1], 1)
    await flushMicrotasks()

    expect(controller.getPageState(0).status).toBe('rendered')
    expect(controller.getPageState(2).status).toBe('rendered')
    expect(controller.getPageState(1).status).toBe('error')
    expect(controller.getPageState(1).error?.code).toBe('INVALID_CONTENT')
    expect(controller.getPageState(1).error?.message).not.toContain('C:\\secret')

    controller.retryPage(1)
    await flushMicrotasks()
    expect(controller.getPageState(1).status).toBe('rendered')

    const callsBeforeShift = renderCalls.length
    controller.setWindow([2], 1)
    await flushMicrotasks()

    // 第 0 页离开窗口被清空；第 1、2 页复用不重绘；仅新增第 3 页渲染
    expect(canvases[0]!.width).toBe(0)
    expect(canvases[0]!.height).toBe(0)
    expect(renderCalls.slice(callsBeforeShift)).toEqual([4])
    expect(controller.getPageState(1).status).toBe('rendered')
    expect(controller.getPageState(2).status).toBe('rendered')
    expect(controller.getPageState(3).status).toBe('rendered')

    controller.dispose()
    expect(canvases[1]!.width).toBe(0)
    expect(canvases[2]!.width).toBe(0)
    expect(canvases[3]!.width).toBe(0)
  })
})
