import { describe, expect, it } from 'vitest'
import {
  findBlockIndexForOffset,
  isProbablyReadableText,
  normalizeNewlines,
  splitTextIntoBlocks,
  titleFromFileName,
} from '../../src/shared/text'

describe('文本标准化与分块', () => {
  it('统一混合换行但保留连续空行', () => {
    const normalized = normalizeNewlines('第一段\r\n\r\n第二段\r第三段')
    expect(normalized).toBe('第一段\n\n第二段\n第三段')
    const blocks = splitTextIntoBlocks(normalized, 6)
    expect(blocks.map((block) => block.text).join('')).toBe(normalized)
    expect(blocks.some((block) => block.text === '\n')).toBe(true)
  })

  it('拆分无换行的超长段落并保持连续偏移', () => {
    const text = '甲'.repeat(25)
    const blocks = splitTextIntoBlocks(text, 10)
    expect(blocks.map((block) => block.text.length)).toEqual([10, 10, 5])
    expect(blocks.map((block) => [block.startOffset, block.endOffset])).toEqual([
      [0, 10], [10, 20], [20, 25],
    ])
  })

  it('原样保留行分隔符、段分隔符、CR 和 LF', () => {
    const text = '甲\u2028乙\u2029丙\r丁\r\n\n戊\n'
    const blocks = splitTextIntoBlocks(text)
    expect(blocks.map((block) => block.text)).toEqual(['甲\u2028乙\u2029丙\r丁\r\n', '\n', '戊\n'])
    expect(blocks.map((block) => [block.startOffset, block.endOffset])).toEqual([
      [0, 9], [9, 10], [10, 12],
    ])
  })

  it('空文本不产生块，连续和末尾换行各保留一次', () => {
    expect(splitTextIntoBlocks('')).toEqual([])
    expect(splitTextIntoBlocks('\n\n').map((block) => block.text)).toEqual(['\n', '\n'])
  })

  it('默认块边界保留完整代理对和 UTF-16 锚点', () => {
    const prefix = 'a'.repeat(1_499)
    const text = `${prefix}🚀尾`
    const blocks = splitTextIntoBlocks(text)
    expect(blocks).toEqual([
      { id: '0-1499', text: prefix, startOffset: 0, endOffset: 1_499 },
      { id: '1499-1502', text: '🚀尾', startOffset: 1_499, endOffset: 1_502 },
    ])
    expect(findBlockIndexForOffset(blocks, 1_498)).toBe(0)
    for (const offset of [1_499, 1_500, 1_501]) {
      const blockIndex = findBlockIndexForOffset(blocks, offset)
      expect(blockIndex).toBe(1)
      const block = blocks[blockIndex]
      expect(block.text.charAt(offset - block.startOffset)).toBe(text.charAt(offset))
    }
  })

  it.each([1, 2])('块长为 %i 时保留中文和完整表情', (maxLength) => {
    const blocks = splitTextIntoBlocks('甲🚀乙🐱\n', maxLength)
    expect(blocks.map((block) => block.text)).toEqual(['甲', '🚀', '乙', '🐱', '\n'])
  })

  it('不同块长下连续覆盖正文，保留每个 UTF-16 单位', () => {
    const fragments = ['汉', '🚀', '\n', '\r', '\u2028', '\u2029', 'xyz', '\ud800甲\udc00', '🐱🐶']
    const text = Array.from(
      { length: 129 },
      (_, index) => fragments[(7 * index + (index % 5)) % fragments.length],
    ).join('')
    const characterBoundaries = new Set([0])
    let characterEnd = 0
    for (const character of text) {
      characterEnd += character.length
      characterBoundaries.add(characterEnd)
    }

    for (const maxLength of [1, 2, 3, 5, 11, 1_500]) {
      const blocks = splitTextIntoBlocks(text, maxLength)
      expect(blocks.map((block) => block.text).join('')).toBe(text)
      let previousEnd = 0
      for (const block of blocks) {
        expect(block.startOffset).toBe(previousEnd)
        expect(block.endOffset).toBe(block.startOffset + block.text.length)
        expect(characterBoundaries.has(block.endOffset)).toBe(true)
        expect(block.text.length).toBeGreaterThan(0)
        if (block.text.length > maxLength) {
          expect(maxLength).toBe(1)
          expect([...block.text]).toHaveLength(1)
        }
        previousEnd = block.endOffset
      }
      expect(previousEnd).toBe(text.length)
    }
  })

  it('根据锚点找到对应块并约束边界', () => {
    const blocks = splitTextIntoBlocks('0123456789', 4)
    expect(findBlockIndexForOffset(blocks, -10)).toBe(0)
    expect(findBlockIndexForOffset(blocks, 6)).toBe(1)
    expect(findBlockIndexForOffset(blocks, 100)).toBe(2)
  })

  it('从文件名提取书名', () => {
    expect(titleFromFileName('  长夜.txt')).toBe('长夜')
    expect(titleFromFileName('.txt')).toBe('未命名书籍')
  })

  it('使用稳定阈值识别 NUL 和异常控制字符', () => {
    expect(isProbablyReadableText('正文\n\t内容')).toBe(true)
    expect(isProbablyReadableText('正文\u0000内容')).toBe(false)
    expect(isProbablyReadableText(`${'a'.repeat(99)}\u0001`)).toBe(false)
    expect(isProbablyReadableText(`${'a'.repeat(100)}\u0001`)).toBe(true)
  })

  it('在合理时间内切分约 10 MB 的无换行长文本', () => {
    const text = '长'.repeat(10 * 1024 * 1024)
    const startedAt = performance.now()
    const blocks = splitTextIntoBlocks(text)
    const elapsed = performance.now() - startedAt
    expect(blocks[0].startOffset).toBe(0)
    expect(blocks.at(-1)?.endOffset).toBe(text.length)
    expect(blocks.reduce((length, block) => length + block.text.length, 0)).toBe(text.length)
    expect(elapsed).toBeLessThan(2_000)
  }, 10_000)
})
