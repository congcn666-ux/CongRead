// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { scanTxtChapterCandidates, type ChapterNumberStyle } from '../../src/main/services/chapters/candidates'
import { MAX_CHAPTER_NUMBER, MAX_CHAPTER_TITLE_UNITS, parseChapterNumber, scoreTxtChapterCandidate, selectTxtChapterCandidates,
  TXT_CHAPTER_RULE_VERSION, TXT_CHAPTER_SCORE_THRESHOLD } from '../../src/main/services/chapters/scoring'
import { CHAPTER_CORPUS } from '../fixtures/chapters/corpus'

const valid: readonly (readonly [string, ChapterNumberStyle, number])[] = [
  ['1', 'arabic', 1], ['001', 'arabic', 1], ['999999', 'arabic', 999999], ['１２', 'fullwidth', 12], ['００１', 'fullwidth', 1],
  ['一', 'chinese', 1], ['十', 'chinese', 10], ['一十', 'chinese', 10], ['十二', 'chinese', 12], ['一百零二', 'chinese', 102],
  ['两百', 'chinese', 200], ['一〇二', 'chinese', 102], ['一千零一', 'chinese', 1001], ['一万零三', 'chinese', 10003],
  ['十万', 'chinese', 100000], ['十二万三千四百五十六', 'chinese', 123456], ['九十九万九千九百九十九', 'chinese', 999999],
  ['IV', 'roman', 4], ['ix', 'roman', 9], ['MCMXCIX', 'roman', 1999], ['MMMCMXCIX', 'roman', 3999],
]
const invalid: readonly (readonly [string, ChapterNumberStyle])[] = [
  ['', 'arabic'], ['0', 'arabic'], ['1000000', 'arabic'], ['1e2', 'arabic'], ['1.5', 'arabic'], ['-1', 'arabic'], ['1x', 'arabic'], ['１２', 'arabic'],
  ['０', 'fullwidth'], ['１２3', 'fullwidth'], ['零', 'chinese'], ['十十', 'chinese'], ['一百百', 'chinese'], ['一万万', 'chinese'],
  ['一百二', 'chinese'], ['一百零零一', 'chinese'], ['一2', 'chinese'], ['万', 'chinese'], ['IIII', 'roman'], ['VX', 'roman'],
  ['IIV', 'roman'], ['MMMM', 'roman'], ['', 'roman'], ['0', 'roman'],
]
describe('F01-03 编号与评分', () => {
  it.each(valid)('规范编号 %s/%s 为 %i', (text, style, expected) => { expect(parseChapterNumber(text, style)).toBe(expected) })
  it.each(invalid)('无效/歧义编号 %s/%s 不能获得编号加分', (text, style) => { expect(parseChapterNumber(text, style)).toBeNull() })
  it.each(CHAPTER_CORPUS)('$id 的真实筛选结果严格等于预先提交的人工期望，不改反例', (sample) => {
    const result = [...selectTxtChapterCandidates(sample.lines.join('\n'))]
    expect(result.map(({ candidate }) => ({ line: candidate.lineNumber, title: candidate.title, kind: candidate.kind })))
      .toEqual(sample.expected.map(({ line, title, kind }) => ({ line, title, kind })))
    for (const rejected of sample.rejected ?? []) expect(result.some(({ candidate }) => candidate.lineNumber === rejected.line)).toBe(false)
  })
  it('固定规则版本/阈值，临界 6 分通过，缺少上下文的 5 分不能入目录', () => {
    expect(TXT_CHAPTER_RULE_VERSION).toBe(1); expect(TXT_CHAPTER_SCORE_THRESHOLD).toBe(6)
    expect(MAX_CHAPTER_TITLE_UNITS).toBe(64); expect(MAX_CHAPTER_NUMBER).toBe(999999)
    const candidate = [...scanTxtChapterCandidates('第一章初见')][0]!
    const boundary = { ...candidate, features: { ...candidate.features, blankAfter: false } }
    expect(scoreTxtChapterCandidate(boundary)).toEqual({ number: 1, score: 6, accepted: true })
    expect(scoreTxtChapterCandidate({ ...boundary, features: { ...boundary.features, blankBefore: false } }))
      .toEqual({ number: 1, score: 5, accepted: false })
  })
  it('64 单位标题可参与评分，65 单位即拒绝，不以短行正则替代长度门槛', () => {
    const text = '第一章 ' + '长'.repeat(60), candidate = [...scanTxtChapterCandidates(text)][0]!
    expect(candidate.title).toHaveLength(64); expect(scoreTxtChapterCandidate(candidate).accepted).toBe(true)
    const [long] = scanTxtChapterCandidates(text + '长')
    expect(scoreTxtChapterCandidate(long!).accepted).toBe(false)
  })
  it('句末句号即使隔空行也降分，短问句标题仍可由明确分隔和空行支撑', () => {
    expect([...selectTxtChapterCandidates('\nChapter 2 was skipped.\n\n')]).toEqual([])
    expect([...selectTxtChapterCandidates('\n第十章 真的结束了吗？\n\n')]).toHaveLength(1)
  })
  it('结果冻结，评分不修改候选，取消沿用真实扫描器语义', () => {
    const candidate = [...scanTxtChapterCandidates('第一章 起点')][0]!, before = JSON.stringify(candidate), result = scoreTxtChapterCandidate(candidate)
    expect(Object.isFrozen(result)).toBe(true); expect(JSON.stringify(candidate)).toBe(before)
    const selected = [...selectTxtChapterCandidates('第一章 起点')][0]!
    expect(Object.isFrozen(selected)).toBe(true); expect(Object.isFrozen(selected.candidate)).toBe(true)
    const controller = new AbortController(); controller.abort()
    expect(() => [...selectTxtChapterCandidates('第一章 起点', { signal: controller.signal })]).toThrow('章节分析已取消。')
  })
})
