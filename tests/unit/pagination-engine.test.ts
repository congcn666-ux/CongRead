import { describe, expect, it } from 'vitest'
import {
  PaginationScheduler,
  buildPaginationSnapshot,
  computePageBreakAt,
  computePageBreaksFromBoxes,
  computePreviousPageStart,
  findPageIndexForTop,
  type VerticalBox,
} from '../../src/renderer/features/pagination'

function uniformLines(count: number, lineHeight: number, startY = 0): VerticalBox[] {
  return Array.from({ length: count }, (_, idx) => ({
    top: startY + idx * lineHeight,
    bottom: startY + (idx + 1) * lineHeight,
  }))
}

describe('F20-02 动态分页核心引擎', () => {
  it('十万行连续分页保持完整边界并限制扫描耗时', () => {
    const lines = Array.from({ length: 100_000 }, (_, i) => ({ top: 32 * i, bottom: 32 * (i + 1) }))
    const start = performance.now()
    const pages = computePageBreaksFromBoxes(lines, 650, 3_200_000)
    const elapsed = performance.now() - start
    expect(pages).toHaveLength(5000)
    expect(pages.every((page, i) => page.startTop === i * 640 && page.endTop === (i + 1) * 640)).toBe(true)
    expect(elapsed).toBeLessThan(500)
  })

  it('随容器视口高度与排版行高动态变化页数，绝不在半行处截断', () => {
    // 20 行，每行 36px，总高 720px
    const lines = uniformLines(20, 36)
    // 视口 160px：每页可完整放 4 行（144px），第 5 行（144..180）跨界 -> 切在 144px
    const pagesSmall = computePageBreaksFromBoxes(lines, 160, 720)
    expect(pagesSmall).toHaveLength(5)
    expect(pagesSmall.map(p => [p.startTop, p.endTop, p.clipHeight])).toEqual([
      [0, 144, 144],
      [144, 288, 144],
      [288, 432, 144],
      [432, 576, 144],
      [576, 720, 160],
    ])

    // 增大字号/行高至 54px（总高 1080px），同一 160px 视口每页仅容 2 行（108px） -> 10 页
    const biggerLines = uniformLines(20, 54)
    const pagesLargerFont = computePageBreaksFromBoxes(biggerLines, 160, 1080)
    expect(pagesLargerFont).toHaveLength(10)
    expect(pagesLargerFont[0]).toMatchObject({ startTop: 0, endTop: 108, clipHeight: 108 })

    // 拉高容器视口至 380px：36px 行高每页可容 10 行（360px） -> 2 页
    const pagesTallViewport = computePageBreaksFromBoxes(lines, 380, 720)
    expect(pagesTallViewport).toHaveLength(2)
    expect(pagesTallViewport[0]).toMatchObject({ startTop: 0, endTop: 360, clipHeight: 360 })
    expect(pagesTallViewport[1]).toMatchObject({ startTop: 360, endTop: 720 })
  })

  it('不可分割图片与超长单块绝不截断或死循环', () => {
    const boxes: VerticalBox[] = [
      { top: 0, bottom: 30 },
      { top: 30, bottom: 60 },
      { top: 70, bottom: 250, unbreakable: true }, // 180px 图片跨过 200px 视口底线
      { top: 260, bottom: 290 },
    ]
    const pages = computePageBreaksFromBoxes(boxes, 200, 300)
    // 第一页在图片顶部 70px 截断，图片完整推到第二页（70..250），末行（260..290）跨 270 推到第三页
    expect(pages).toHaveLength(3)
    expect(pages[0]).toMatchObject({ startTop: 0, endTop: 70, clipHeight: 70 })
    expect(pages[1]).toMatchObject({ startTop: 70, endTop: 260, clipHeight: 190 })
    expect(pages[2]).toMatchObject({ startTop: 260, endTop: 300 })

    // 超高单图（450px > 200px 视口）必须严格单调前进，绝不死循环
    const oversized: VerticalBox[] = [{ top: 0, bottom: 450, unbreakable: true }]
    const giantPages = computePageBreaksFromBoxes(oversized, 200, 450)
    expect(giantPages).toHaveLength(3)
    expect(giantPages[0]!.startTop).toBe(0)
    expect(giantPages[1]!.startTop).toBe(200)
    expect(giantPages[2]!.startTop).toBe(400)
  })

  it('支持空内容、单页内容、二分定位与上一页行顶回退', () => {
    expect(computePageBreaksFromBoxes([], 500, 0)).toHaveLength(1)
    expect(computePageBreaksFromBoxes(uniformLines(3, 30), 500, 90)).toHaveLength(1)

    const lines = uniformLines(20, 36)
    const pages = computePageBreaksFromBoxes(lines, 160, 720)
    expect(findPageIndexForTop(pages, 0)).toBe(0)
    expect(findPageIndexForTop(pages, 143)).toBe(0)
    expect(findPageIndexForTop(pages, 144)).toBe(1)
    expect(findPageIndexForTop(pages, 600)).toBe(4)

    // 向上翻页对齐到行顶
    const prevTop = computePreviousPageStart(lines, 288, 160)
    expect(prevTop).toBe(144)
    expect(computePreviousPageStart(lines, 0, 160)).toBe(0)
  })

  it('支持大文档虚拟估算快照与精确页表快照，且仅保留易失视图字段', () => {
    const exactPages = computePageBreaksFromBoxes(uniformLines(20, 36), 160, 720)
    const exact = buildPaginationSnapshot({
      scrollTop: 288,
      viewportHeight: 160,
      contentHeight: 720,
      exactPages,
      generation: 3,
    })
    expect(exact).toEqual({
      currentPage: 3,
      totalPages: 5,
      atStart: false,
      atEnd: false,
      startTop: 288,
      clipHeight: 144,
      calculating: false,
      generation: 3,
    })

    // 虚拟流大书（无全量 exactPages）
    const virtualStart = buildPaginationSnapshot({
      scrollTop: 0,
      viewportHeight: 500,
      contentHeight: 250_000,
      exactPages: null,
      clipHeight: 480,
    })
    expect(virtualStart.currentPage).toBe(1)
    expect(virtualStart.totalPages).toBeGreaterThan(500)
    expect(virtualStart.atStart).toBe(true)
    expect(virtualStart.atEnd).toBe(false)

    const virtualEnd = buildPaginationSnapshot({
      scrollTop: 249_500,
      viewportHeight: 500,
      contentHeight: 250_000,
      exactPages: null,
      clipHeight: 480,
    })
    expect(virtualEnd.currentPage).toBe(virtualEnd.totalPages)
    expect(virtualEnd.atEnd).toBe(true)
  })

  it('PaginationScheduler 在并发重排时取消过期计算并只提交最新代次', async () => {
    const scheduler = new PaginationScheduler()
    const committed: number[] = []

    const first = scheduler.schedule((isCancelled, gen) => {
      if (!isCancelled()) committed.push(gen)
      return gen
    })
    const second = scheduler.schedule((isCancelled, gen) => {
      if (!isCancelled()) committed.push(gen)
      return gen
    })

    const [r1, r2] = await Promise.all([first.promise, second.promise])
    expect(r1).toBeNull()
    expect(r2).toBe(second.generation)
    expect(committed).toEqual([second.generation])

    const third = scheduler.schedule((isCancelled, gen) => {
      if (!isCancelled()) committed.push(gen)
      return gen
    })
    third.cancel()
    expect(await third.promise).toBeNull()
    expect(committed).toEqual([second.generation])
  })

  it('computePageBreakAt 在空白间距与边界处保持单调前进', () => {
    const single = computePageBreakAt([{ top: 500, bottom: 540 }], 0, 200, 1000)
    expect(single.nextStart).toBe(200)
    expect(single.isEnd).toBe(false)
  })
})
