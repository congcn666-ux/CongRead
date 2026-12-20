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

it.each(['shared', 'varied', 'dense'] as const)('%s 样本保留 128 个独立定位结果', shape => {
  const { before, after, anchors, shift } = encodingSample(128, shape)
  expect(relocateEncodingAnchors(before, after, anchors)).toEqual(
    anchors.map(({ id, kind, start }) => ({ id, kind, status: 'found', confidence: 1, start: start.offset + shift, end: null })))
})

it('代理对内部偏移、组合字符和跨块标记保持逐项语义', () => {
  const before = '甲🌊e\u0301海湾。乙'
  const after = '前'.repeat(262142) + before
  const locator = (offset: number) => ({ schemaVersion: 1 as const, format: 'txt' as const, offset })
  const anchors = Array.from({ length: before.length }, (_, offset) => ({
    id: String(offset), kind: 'note' as const, orphaned: false, start: locator(offset), end: locator(offset + 1),
  }))
  const results = relocateEncodingAnchors(before, after, anchors)
  expect(results).toEqual(anchors.flatMap(anchor => relocateEncodingAnchors(before, after, [anchor])))
  expect(results.map(r => r.start)).toEqual(anchors.map(a => a.start.offset + 262142))
})
