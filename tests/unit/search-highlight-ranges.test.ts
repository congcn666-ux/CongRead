import { describe, expect, it, vi } from 'vitest'
import { searchHighlightRanges } from '../../src/renderer/features/search/search-highlight-ranges'
import { createLiteralMatcher } from '../../src/shared/search/literal-matcher'
import { splitTextIntoBlocks } from '../../src/shared/text'

const asciiLower = (value: string) => value.replace(/[A-Z]/g, (letter) => letter.toLowerCase())

describe('正文高亮 UTF-16 范围', () => {
  it.each([
    { text: 'AaAa', keyword: 'aa', selected: 1, blockSize: 1 },
    { text: 'AaAa', keyword: 'aa', selected: 1, blockSize: 1500 },
    { text: 'KKk AÄaä AΣaσ Aİai A[I]a[i]', keyword: 'k', selected: 2, blockSize: 2 },
    { text: 'KKk AÄaä AΣaσ Aİai A[I]a[i]', keyword: 'aÄ', selected: null, blockSize: 2 },
    { text: 'KKk AÄaä AΣaσ Aİai A[I]a[i]', keyword: 'a[i]', selected: 24, blockSize: 3 },
    { text: '前A\nb后\u2028A\nb', keyword: 'a\nB', selected: 1, blockSize: 1500 },
    { text: '前A\nb后\u2029A\nb', keyword: 'a\nB', selected: 6, blockSize: 1 },
    { text: 'x'.repeat(1498) + 'Q🧭ÄZ\u2028q🧭ÄZ\u2029q🧭äz', keyword: 'q🧭Äz', selected: 1498, blockSize: 1500 },
  ])('逐 UTF-16 单位核对匹配、合并及分块 ($keyword, 块长 $blockSize)', ({ text, keyword, selected, blockSize }) => {
    const folded = asciiLower(text)
    const needle = asciiLower(keyword)
    const expectedOrdinary = new Set<number>()
    const expectedCurrent = new Set<number>()
    for (let offset = folded.indexOf(needle); offset >= 0; offset = folded.indexOf(needle, offset + 1)) {
      const group = offset === selected ? expectedCurrent : expectedOrdinary
      for (let unit = offset; unit < offset + keyword.length; ++unit) group.add(unit)
    }
    const seenOrdinary = new Set<number>()
    const seenCurrent = new Set<number>()
    const target = { keyword, current: selected === null ? null : { offset: selected, length: keyword.length } }
    const matcher = createLiteralMatcher(keyword)
    for (const block of splitTextIntoBlocks(text, blockSize)) {
      let previousOrdinaryEnd = -1
      for (const { start, end, current } of searchHighlightRanges(text, block, target, matcher)) {
        expect(start).toBeGreaterThanOrEqual(0)
        expect(end).toBeGreaterThan(start)
        expect(end).toBeLessThanOrEqual(block.text.length)
        if (!current) {
          expect(start).toBeGreaterThan(previousOrdinaryEnd)
          previousOrdinaryEnd = end
        }
        const group = current ? seenCurrent : seenOrdinary
        for (let unit = start + block.startOffset; unit < end + block.startOffset; ++unit) group.add(unit)
      }
    }
    expect(seenOrdinary).toEqual(expectedOrdinary)
    expect(seenCurrent).toEqual(expectedCurrent)
  })

  it('密集单字邻接范围合并，当前字保持自己的精确范围', () => {
    const text = 'aA'.repeat(750)
    const [block] = splitTextIntoBlocks(text)
    const ranges = [...searchHighlightRanges(text, block, { keyword: 'A', current: { offset: 100, length: 1 } }, createLiteralMatcher('A'))]
    expect(ranges).toEqual(expect.arrayContaining([
      { start: 0, end: 100, current: false },
      { start: 100, end: 101, current: true },
      { start: 101, end: 1500, current: false },
    ]))
    expect(ranges).toHaveLength(3)
  })

  it('只匹配指定块和词长以内的两侧上下文，侧翼不生成块外范围', () => {
    const keyword = 'Ab'.repeat(64)
    const before = '前'.repeat(30_000) + keyword
    const text = before + '中'.repeat(1500) + keyword.toUpperCase() + '后'.repeat(30_000)
    const block = { id: 'visible', startOffset: before.length, endOffset: before.length + 1500, text: '中'.repeat(1500) }
    const matcher = vi.fn(createLiteralMatcher(keyword))
    expect([...searchHighlightRanges(text, block, { keyword, current: null }, matcher)]).toEqual([])
    expect(matcher).toHaveBeenCalledOnce()
    expect(matcher).toHaveBeenCalledWith(text.slice(block.startOffset - 127, block.endOffset + 127), 1500 + 127)
  })
})
