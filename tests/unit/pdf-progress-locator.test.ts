// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { deserializePdfLocator, serializePdfLocator } from '../../src/shared/locator'
import {
  buildPdfProgressLocator,
  buildPdfQuoteFromText,
  buildPdfSelectionLocator,
  calculatePdfReadingPercentage,
  computeContinuousScrollTopForLocator,
  extractNormalizedYFromScroll,
  relocatePdfLocator,
  updateBoundedPageTextSample,
} from '../../src/renderer/features/pdf/locator'
import { computeContinuousPageLayout } from '../../src/renderer/features/pdf/view-state'

describe('F21-08 PDF Locator 构造、归一化坐标、Quote 与重定位', () => {
  it('从页面文本与选区构造带上下文的 TextQuote，空白页不伪造 quote', () => {
    const pageText = '潮声拍打着石阶，远处的海港灯塔在雾中眨了眼，归航的船慢慢靠岸。'
    expect(buildPdfQuoteFromText(pageText, '海港灯塔')).toEqual({
      exact: '海港灯塔',
      prefix: '潮声拍打着石阶，远处的',
      suffix: '在雾中眨了眼，归航的船慢慢靠岸。',
    })
    expect(buildPdfQuoteFromText(pageText, { startOffset: 8, endOffset: 15 })).toEqual({
      exact: '远处的海港灯塔',
      prefix: '潮声拍打着石阶，',
      suffix: '在雾中眨了眼，归航的船慢慢靠岸。',
    })
    expect(buildPdfQuoteFromText(pageText)).toEqual({ exact: pageText })
    expect(buildPdfQuoteFromText('   \n\t ')).toBeUndefined()
  })

  it('构造与序列化包含页码、归一化坐标与 quote 的 PdfLocator，并支持选区起止定位', () => {
    const progress = buildPdfProgressLocator(2, { x: 0.125, y: 0.45678, pageText: 'Page 3 harbor notes' })
    expect(progress).toEqual({
      schemaVersion: 1,
      format: 'pdf',
      pageIndex: 2,
      x: 0.125,
      y: 0.4568,
      quote: { exact: 'Page 3 harbor notes' },
    })
    expect(deserializePdfLocator(serializePdfLocator(progress))).toEqual(progress)

    const selection = buildPdfSelectionLocator({
      pageIndex: 1,
      text: 'Pier',
      startRunIndex: 0,
      endRunIndex: 0,
      normX: 0.2,
      normY: 0.3,
      normWidth: 0.25,
      normHeight: 0.1,
    }, 'At the Pier before dusk')
    expect(selection.start).toEqual({
      schemaVersion: 1,
      format: 'pdf',
      pageIndex: 1,
      x: 0.2,
      y: 0.3,
      quote: { exact: 'Pier', prefix: 'At the ', suffix: ' before dusk' },
    })
    expect(selection.end).toEqual({
      schemaVersion: 1,
      format: 'pdf',
      pageIndex: 1,
      x: 0.45,
      y: 0.4,
    })
  })

  it('连续滚动位置与归一化 Y 坐标精确往返，越界页码安全钳位重定位', () => {
    const layout = computeContinuousPageLayout(5, 1, new Map(), { width: 400, height: 600 }, 16, 16)
    const locator = buildPdfProgressLocator(2, { y: 0.4, pageText: 'Third page content' })
    const scrollTop = computeContinuousScrollTopForLocator(layout, locator)
    expect(scrollTop).toBe(layout.tops[2]! + 240)
    expect(extractNormalizedYFromScroll(layout, 2, scrollTop)).toBeCloseTo(0.4, 3)

    expect(calculatePdfReadingPercentage(0, 3, 0)).toBe(0)
    expect(calculatePdfReadingPercentage(1, 3, 0.5)).toBe(50)
    expect(calculatePdfReadingPercentage(0, 1, 0.5)).toBe(50)

    const clamped = relocatePdfLocator(buildPdfProgressLocator(99, { y: 0.5, quote: { exact: 'Third' } }), 5, 'Third page')
    expect(clamped.clamped).toBe(true)
    expect(clamped.locator.pageIndex).toBe(4)
    expect(clamped.quoteMatched).toBe(true)
  })

  it('Q08-02 页文本采样缓存按 LRU 与字符长度双重封顶，不因长文档持续滚动无限增长', () => {
    const cache = new Map<number, string>()
    const longPage = '海风翻动书页 '.repeat(400) + '🌊'
    for (let page = 0; page < 40; page += 1) {
      expect(updateBoundedPageTextSample(cache, page, `Page ${page} ${longPage}`, 24, 256)).toBe(true)
    }
    expect(cache.size).toBe(24)
    expect(cache.has(0)).toBe(false)
    expect(cache.has(15)).toBe(false)
    expect(cache.has(16)).toBe(true)
    expect(cache.has(39)).toBe(true)
    for (const excerpt of cache.values()) {
      expect(excerpt.length).toBeLessThanOrEqual(256)
    }
    // 相同归一化摘录再次写入返回 false，避免触发多余重渲染
    expect(updateBoundedPageTextSample(cache, 39, `Page 39   ${longPage}`, 24, 256)).toBe(false)
    // 截断边界不会劈开 UTF-16 代理对
    const edge = new Map<number, string>()
    updateBoundedPageTextSample(edge, 0, `${'a'.repeat(255)}🌊尾`, 24, 256)
    expect(edge.get(0)).toBe('a'.repeat(255))
  })
})
