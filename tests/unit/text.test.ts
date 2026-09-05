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
