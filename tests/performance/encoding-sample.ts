import type { EncodingAnchor } from '../../src/shared/encoding'
import { createTxtLocator } from '../../src/shared/locator'

export function encodingSample(count = 128, shape: 'shared' | 'varied' | 'dense' = 'shared') {
  const filler = '潮声拍岸，风吹帆影。'.repeat(5350)
  const blocks = Array.from({ length: count }, (_, i) =>
    filler + (shape === 'dense' ? '潮声拍岸' : shape === 'varied' ? String(i).padStart(4, '0') : '🌊航标') +
      String(i).padStart(5, '0') + '，海风吹过安静的码头。\n')
  const before = blocks.join('')
  const prefix = '重解码😀'
  const after = prefix + before
  const anchors: EncodingAnchor[] = blocks.map((block, index) => ({
    id: String(index), kind: 'bookmark', orphaned: false, end: null,
    start: createTxtLocator(index * block.length + filler.length, before.length),
  }))
  return { before, after, anchors, shift: prefix.length }
}
