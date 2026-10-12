// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { MAX_CHAPTER_CANDIDATE_UNITS, scanTxtChapterCandidates } from '../../src/main/services/chapters/candidates'
import { CHAPTER_CORPUS } from '../fixtures/chapters/corpus'

describe('F01-02 按行章节候选与原始特征', () => {
  it.each(CHAPTER_CORPUS)('$id 的全部正例都产生标题/原始行/TXT Locator，但本阶段不冒充过滤结果', (sample) => {
    const text = sample.lines.join('\n'), candidates = [...scanTxtChapterCandidates(text)]
    for (const expected of sample.expected) {
      const offset = sample.lines.slice(0, expected.line - 1).reduce((sum, line) => sum + line.length + 1, 0) + sample.lines[expected.line - 1]!.indexOf(expected.title)
      expect(candidates.find((item) => item.lineNumber === expected.line)).toMatchObject({ title: expected.title, kind: expected.kind,
        locator: { schemaVersion: 1, format: 'txt', offset } })
    }
    expect(candidates.every((item) => item.title.length <= MAX_CHAPTER_CANDIDATE_UNITS && text.slice(item.locator.offset).startsWith(item.title))).toBe(true)
  })
  it('特征包含长度、正文标点、前后空行与分隔；边界作为空白，不混入评分', () => {
    const text = '前文。\n第 1 回　江湖\n正文。\n\nChapter IV: Why?\n\n尾文', candidates = [...scanTxtChapterCandidates(text)]
    expect(candidates[0]).toEqual({ lineNumber: 2, title: '第 1 回　江湖', kind: 'episode', numberText: '1', numberStyle: 'arabic',
      locator: { schemaVersion: 1, format: 'txt', offset: 4 }, features: { titleLength: 8, tailLength: 2,
        sentencePunctuationCount: 0, hasDelimiter: true, blankBefore: false, blankAfter: false } })
    expect(candidates[1]).toMatchObject({ numberText: 'IV', numberStyle: 'roman', features: {
      sentencePunctuationCount: 1, hasDelimiter: true, blankBefore: true, blankAfter: true } })
    expect(candidates[0]).not.toHaveProperty('score')
    for (const item of candidates) {
      expect(Object.isFrozen(item)).toBe(true); expect(Object.isFrozen(item.features)).toBe(true); expect(Object.isFrozen(item.locator)).toBe(true)
    }
  })
  it('不在候选阶段隐藏正文假阳性或不规范编号，留给 F01-03 判定', () => {
    const result = [...scanTxtChapterCandidates('第一章已经读过了\nChapter 0 Nothing\nChapter IIII Invalid')]
    expect(result.map((item) => item.numberText)).toEqual(['一', '0', 'IIII'])
    expect(result[0]!.features).toMatchObject({ tailLength: 5, hasDelimiter: false })
  })
  it('标题须位于行首，英文编号须有边界，不把引用或单词前缀当标题', () => {
    expect([...scanTxtChapterCandidates('他说第一章 初见\n“第一章 初见”\n前言：Chapter 1\nChapter 12abc\nChapters 1')]).toEqual([])
  })
  it('CRLF、emoji、缩进保留原始 UTF-16 坐标，不偷偷正规化文本', () => {
    const text = '🚀\r\n　\t第一章 起点\r\n正文', [item] = [...scanTxtChapterCandidates(text)]
    expect(item!.locator.offset).toBe(6); expect(item!.lineNumber).toBe(2)
    expect(text.slice(item!.locator.offset, item!.locator.offset + item!.title.length)).toBe(item!.title)
    expect(item!.features.blankBefore).toBe(false)
  })
  it('超长正文行有界跳过，后续合法标题偏移完整，不按截断后的坐标计算', () => {
    const body = '正文'.repeat(100_000), text = `${body}\n第一章 初见\n正文`
    const candidates = [...scanTxtChapterCandidates(text)]
    expect(candidates).toHaveLength(1); expect(candidates[0]!.locator.offset).toBe(body.length + 1)
    expect([...scanTxtChapterCandidates('第一章 ' + '长'.repeat(MAX_CHAPTER_CANDIDATE_UNITS))]).toEqual([])
  })
  it('可在开始前或逐行迭代期间取消；错误不包含正文', () => {
    const controller = new AbortController(), text = '第一章 初见\n正文\n第二章 再会'
    const iterator = scanTxtChapterCandidates(text, { signal: controller.signal })
    expect(iterator.next().value?.title).toBe('第一章 初见'); controller.abort()
    expect(() => iterator.next()).toThrow('章节分析已取消。')
    expect(() => [...scanTxtChapterCandidates(text, { signal: controller.signal })]).toThrow('章节分析已取消。')
  })
  it('空输入/尾换行不生成伪目录，运行时非字符串明确拒绝', () => {
    for (const text of ['', '\n', '正文\n', '\r\n　\n']) expect([...scanTxtChapterCandidates(text)]).toEqual([])
    expect(() => [...scanTxtChapterCandidates(null as unknown as string)]).toThrow('章节分析输入无效。')
  })
})
