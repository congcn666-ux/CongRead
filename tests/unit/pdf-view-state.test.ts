// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  clampPdfPageIndex,
  computeContinuousPageLayout,
  computeFitWidthScale,
  findVisibleContinuousPages,
  formatPdfZoomPercent,
  getContinuousPageTop,
  parsePdfPageInput,
  resolveEffectivePdfScale,
  stepPdfZoom,
} from '../../src/renderer/features/pdf/view-state'

describe('F21-06 PDF 适合宽度、自定义缩放与页码计算', () => {
  it('规范化 0-based 页码并严格校验 1-based 用户页码输入', () => {
    expect(clampPdfPageIndex(-5, 10)).toBe(0)
    expect(clampPdfPageIndex(99, 10)).toBe(9)
    expect(clampPdfPageIndex(3.8, 10)).toBe(3)
    expect(clampPdfPageIndex(0, 0)).toBe(0)

    expect(parsePdfPageInput('1', 1000)).toBe(0)
    expect(parsePdfPageInput(' 500 ', 1000)).toBe(499)
    expect(parsePdfPageInput('1000', 1000)).toBe(999)
    for (const invalid of ['', ' ', '0', '-1', '1001', '1.5', '12px', 'abc']) {
      expect(parsePdfPageInput(invalid, 1000)).toBeNull()
    }
    expect(parsePdfPageInput('1', 0)).toBeNull()
  })

  it('按容器宽度与页宽计算适合宽度倍率，并按预设档位步进缩放', () => {
    expect(computeFitWidthScale(832, 400, 32)).toBe(2)
    expect(computeFitWidthScale(232, 800, 32)).toBe(0.25)
    expect(computeFitWidthScale(4032, 400, 32)).toBe(5)
    expect(computeFitWidthScale(20, 400, 32)).toBe(0.25)

    expect(resolveEffectivePdfScale('fit-width', 1.5, 632, 300, 32)).toBe(2)
    expect(resolveEffectivePdfScale('custom', 1.5, 632, 300, 32)).toBe(1.5)

    expect(stepPdfZoom(1, 'in')).toBe(1.25)
    expect(stepPdfZoom(1.25, 'in')).toBe(1.5)
    expect(stepPdfZoom(1, 'out')).toBe(0.75)
    expect(stepPdfZoom(0.25, 'out')).toBe(0.25)
    expect(stepPdfZoom(5, 'in')).toBe(5)
    expect(formatPdfZoomPercent(1.25)).toBe('125%')
  })

  it('为千页文档计算连续虚拟布局，支持异形页并在滚动时准确反馈当前页', () => {
    const measured = new Map<number, { width: number; height: number }>([
      [0, { width: 200, height: 400 }],
      [1, { width: 400, height: 200 }],
    ])
    const layout = computeContinuousPageLayout(1000, 1, measured, { width: 200, height: 300 }, 16, 16)
    expect(layout.pageCount).toBe(1000)
    expect(layout.tops[0]).toBe(16)
    expect(layout.heights[0]).toBe(400)
    expect(layout.tops[1]).toBe(432)
    expect(layout.heights[1]).toBe(200)
    expect(layout.tops[2]).toBe(648)

    const topAt500 = getContinuousPageTop(layout, 499)
    const found = findVisibleContinuousPages(layout, topAt500, 500)
    expect(found.currentPageIndex).toBe(499)
    expect(found.visiblePages).toEqual([499, 500])

    // 滚动到页面 0 仅露出底部 60px、页面 1 完整露出 200px，当前页应判定为页面 1
    const overlapCheck = findVisibleContinuousPages(layout, 356, 320)
    expect(overlapCheck.visiblePages).toEqual([0, 1, 2])
    expect(overlapCheck.currentPageIndex).toBe(1)
  })
})
