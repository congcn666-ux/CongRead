// @vitest-environment node
import { expect, it } from 'vitest'
import { relocateEncodingAnchors } from '../../src/main/services/encoding-relocation'
import { encodingSample } from '../performance/encoding-sample'

it('编码切换性能样本接近 20 MiB，所有定位点按 UTF-16 偏移移动', () => {
  const { before, after, anchors, shift } = encodingSample()
  expect(Buffer.byteLength(before)).toBeGreaterThan(19 * 1024 ** 2)
  expect(Buffer.byteLength(after)).toBeLessThan(20 * 1024 ** 2)
  expect(anchors).toHaveLength(128)
  expect(shift).toBe(5)
  expect(anchors.every(a => before.startsWith('🌊', a.start.offset))).toBe(true)
  const sample = encodingSample(4)
  expect(relocateEncodingAnchors(sample.before, sample.after, sample.anchors).map(a => a.start))
    .toEqual(sample.anchors.map(a => a.start.offset + shift))
})

it('128 个同前缀书签保留所有独立定位结果', () => {
  const { before, after, anchors, shift } = encodingSample()
  expect(relocateEncodingAnchors(before, after, anchors)).toEqual(
    anchors.map(({ id, kind, start }) => ({ id, kind, status: 'found', confidence: 1, start: start.offset + shift, end: null })))
})
