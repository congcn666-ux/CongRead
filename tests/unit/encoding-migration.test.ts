import { expect, it } from 'vitest'
import { resolveBookmarkCollisions } from '../../src/main/services/encoding-migration'
import type { EncodingAnchor, EncodingMatch } from '../../src/shared/encoding'
import { createTxtLocator } from '../../src/shared/locator'

it('目标书签冲突沿占用链传递，保留可交换位置及同处批注', () => {
  const anchors: EncodingAnchor[] = Array.from({ length: 9 }, (_, i) => ({
    id: String(i), kind: i === 8 ? 'note' : 'bookmark', start: createTxtLocator(i, 20), end: null, orphaned: false,
  }))
  const matches: EncodingMatch[] = [1, 2, null, 10, 10, 3, 7, 6, 10].map((start, i) => ({
    id: String(i), kind: anchors[i].kind, status: start === null ? 'missing' : 'found',
    confidence: start === null ? 0 : 1, start, end: i === 8 ? 11 : null,
  }))
  resolveBookmarkCollisions(anchors, matches)
  expect(matches.map(match => match.status)).toEqual([
    'ambiguous', 'ambiguous', 'missing', 'ambiguous', 'ambiguous', 'ambiguous', 'found', 'found', 'found',
  ])
  expect(matches.map(match => match.start)).toEqual([null, null, null, null, null, null, 7, 6, 10])
})
