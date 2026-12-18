import { expect, it } from 'vitest'
import { linkBox } from '../../src/renderer/features/pdf/PdfLinkLayer'

const viewport = { width: 100, height: 200, scale: 1, rotation: 90, transform: [0, 1, 1, 0, 0, 0] }

it('旋转页按视口投影书内链接并裁掉页外部分', () => {
  expect(linkBox([100, 75, -50, 25], viewport)).toEqual({
    left: '25%', top: '0%', width: '50%', height: '50%',
  })
})

it('拒绝非有限坐标、空矩形和完全越界的链接', () => {
  for (const rect of [null, [1, 2], [1, 2, NaN, 4], [0, 0, 0, 1], [10, 150, 40, 170]]) {
    expect(linkBox(rect, viewport)).toBeNull()
  }
})
