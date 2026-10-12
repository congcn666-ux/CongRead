// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { CHAPTER_CORPUS } from '../fixtures/chapters/corpus'

describe('F01-01 自建章节样本契约（不是识别实现）', () => {
  it('样本 ID 唯一，正反例及四种标题形式均覆盖', () => {
    expect(CHAPTER_CORPUS).toHaveLength(16)
    expect(new Set(CHAPTER_CORPUS.map((value) => value.id)).size).toBe(CHAPTER_CORPUS.length)
    const expected = CHAPTER_CORPUS.flatMap((value) => value.expected)
    expect(expected).toHaveLength(26)
    for (const pattern of [/第.+章/, /第.+回/, /卷/, /chapter/i]) expect(expected.some((item) => pattern.test(item.title))).toBe(true)
    expect(CHAPTER_CORPUS.flatMap((value) => value.rejected ?? [])).toHaveLength(16)
  })
  it.each(CHAPTER_CORPUS)('$id 的人工期望引用真实原始行，顺序/父级明确，不重写样本', (sample) => {
    const before = sample.lines.join('\n'), numbers = sample.expected.map((item) => item.line)
    expect([...numbers].sort((a, b) => a - b)).toEqual(numbers)
    expect(new Set(numbers).size).toBe(numbers.length)
    for (const item of sample.expected) {
      expect(sample.lines[item.line - 1]?.trim()).toBe(item.title)
      if (item.parentLine === null) expect(item.level).toBe(0)
      else {
        expect(item.parentLine).toBeLessThan(item.line)
        expect(item.level).toBe(1)
        expect(sample.expected.find((parent) => parent.line === item.parentLine)).toMatchObject({ kind: 'volume', level: 0, parentLine: null })
      }
    }
    for (const rejected of sample.rejected ?? []) {
      expect(rejected.line).toBeGreaterThan(0); expect(rejected.line).toBeLessThanOrEqual(sample.lines.length)
      expect(numbers).not.toContain(rejected.line); expect(rejected.reason.length).toBeGreaterThan(0)
    }
    expect(sample.lines.join('\n')).toBe(before)
  })
  it('TXT 标题位置按 UTF-16 计数，emoji 和缩进不能当成码点或字节数', () => {
    const sample = CHAPTER_CORPUS.find((value) => value.id === 'unicode-indentation')!, text = sample.lines.join('\n')
    expect(text.indexOf('第一章')).toBe(12)
    expect(Buffer.byteLength(text.slice(0, 12), 'utf8')).not.toBe(12)
    expect([...text.slice(0, 12)]).toHaveLength(10)
  })
  it('空目录是合法期望，不为无章节文本伪造全书根或占位目录', () => {
    for (const id of ['empty', 'blank-only', 'no-headings']) expect(CHAPTER_CORPUS.find((sample) => sample.id === id)!.expected).toEqual([])
  })
})
