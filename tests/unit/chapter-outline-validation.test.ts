// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { analyzeTxtChapters, MAX_TXT_CHAPTERS } from '../../src/main/services/chapters/outline'
import { parseTxtChapterOutline } from '../../src/main/services/chapters/outline-validation'
import { CHAPTER_CORPUS } from '../fixtures/chapters/corpus'

const sample = '第一卷 开始\n\n第一章 初见\n正文😀\n\n第二章 后续\n正文\n\n第二卷 终局\n\n第一章 结束\n尾声'
function valid() { return structuredClone(analyzeTxtChapters(sample)) }

describe('F01-05B 目录事务输入的有界校验', () => {
  it('真实算法全部人工样本均可持久化；返回深冻结副本而不信任输入对象', () => {
    for (const fixture of CHAPTER_CORPUS) {
      const source = analyzeTxtChapters(fixture.lines.join('\n'))
      const result = parseTxtChapterOutline(source)
      expect(result).toEqual(source)
      expect(result).not.toBe(source)
      expect(Object.isFrozen(result)).toBe(true)
      expect(Object.isFrozen(result.chapters)).toBe(true)
      for (const entry of result.chapters) {
        expect(Object.isFrozen(entry)).toBe(true)
        expect(Object.isFrozen(entry.start)).toBe(true)
        expect(Object.isFrozen(entry.end)).toBe(true)
      }
    }
    const source = valid(), result = parseTxtChapterOutline(source)
    Object.assign(source.chapters[0], { title: '已改动', start: { schemaVersion: 1, format: 'txt', offset: 999 } })
    expect(result.chapters[0].title).toBe('第一卷 开始')
    expect(result.chapters[0].start.offset).toBe(0)
  })

  const malformed: Array<[string, (source: ReturnType<typeof valid>) => unknown]> = [
    ['null', () => null], ['array', () => []], ['extra field', (s) => ({ ...s, body: 'private' })],
    ['missing field', (s) => ({ ruleVersion: s.ruleVersion, chapters: s.chapters })],
    ['rule zero', (s) => ({ ...s, ruleVersion: 0 })], ['rule fractional', (s) => ({ ...s, ruleVersion: 1.5 })],
    ['rule overflow', (s) => ({ ...s, ruleVersion: 2 ** 31 })], ['length fractional', (s) => ({ ...s, contentLength: 1.5 })],
    ['length overflow', (s) => ({ ...s, contentLength: 2 ** 31 })], ['chapters object', (s) => ({ ...s, chapters: {} })],
    ['entry null', (s) => ({ ...s, chapters: [null] })], ['entry extra', (s) => { Object.assign(s.chapters[0], { body: 'secret' }); return s }],
    ['title whitespace', (s) => { Object.assign(s.chapters[0], { title: '  第一卷' }); return s }],
    ['title too long', (s) => { Object.assign(s.chapters[0], { title: '章'.repeat(65) }); return s }],
    ['title NUL', (s) => { Object.assign(s.chapters[0], { title: '第一卷\0私密' }); return s }],
    ['title newline', (s) => { Object.assign(s.chapters[0], { title: '第一卷\n私密' }); return s }],
    ['title surrogate', (s) => { Object.assign(s.chapters[0], { title: '第一卷\ud800' }); return s }],
    ['kind string coercion', (s) => { Object.assign(s.chapters[0], { kind: { toString: () => 'volume' } }); return s }],
    ['kind unknown', (s) => { Object.assign(s.chapters[0], { kind: 'root' }); return s }],
    ['number zero', (s) => { Object.assign(s.chapters[0], { number: 0 }); return s }],
    ['number overflow', (s) => { Object.assign(s.chapters[0], { number: 1000000 }); return s }],
    ['order gap', (s) => { Object.assign(s.chapters[1], { order: 2 }); return s }],
    ['level wrong', (s) => { Object.assign(s.chapters[1], { level: 0 }); return s }],
    ['parent wrong', (s) => { Object.assign(s.chapters[1], { parentOrder: 3 }); return s }],
    ['volume nested', (s) => { Object.assign(s.chapters[3], { parentOrder: 0, level: 1 }); return s }],
    ['locator quote', (s) => { Object.assign(s.chapters[0].start, { quote: { exact: 'secret' } }); return s }],
    ['locator future', (s) => { Object.assign(s.chapters[0].start, { schemaVersion: 2 }); return s }],
    ['locator format', (s) => { Object.assign(s.chapters[0].start, { format: 'pdf' }); return s }],
    ['locator negative', (s) => { Object.assign(s.chapters[0].start, { offset: -1 }); return s }],
    ['locator fractional', (s) => { Object.assign(s.chapters[0].start, { offset: 0.5 }); return s }],
    ['locator duplicate', (s) => { Object.assign(s.chapters[1].start, { offset: 0 }); return s }],
    ['locator reversed', (s) => { Object.assign(s.chapters[1].end, { offset: 1 }); return s }],
    ['locator outside', (s) => { Object.assign(s.chapters[0].end, { offset: s.contentLength + 1 }); return s }],
    ['volume incomplete', (s) => { Object.assign(s.chapters[0].end, { offset: s.chapters[1].start.offset }); return s }],
    // The analyzer intentionally shares an end with the next start. Replace only
    // the end object; mutating that alias would move both boundaries and stay valid.
    ['chapter incomplete', (s) => { Object.assign(s.chapters[1], { end: { ...s.chapters[1].end, offset: s.chapters[2].start.offset - 1 } }); return s }],
    ['EOF incomplete', (s) => { Object.assign(s.chapters[4].end, { offset: s.contentLength - 1 }); return s }],
  ]
  it.each(malformed)('拒绝 %s，不将不完整目录写入事务', (_name, transform) => {
    expect(() => parseTxtChapterOutline(transform(valid()))).toThrowError(expect.objectContaining({ code: 'INVALID_REQUEST' }))
  })

  it('20,000 项可以完整校验，多一项明确拒绝而非截断', () => {
    const make = (count: number) => ({ ruleVersion: 1, contentLength: count * 3,
      chapters: Array.from({ length: count }, (_, order) => ({ title: '第一章', kind: 'chapter', number: 1,
        level: 0, order, parentOrder: null, start: { schemaVersion: 1, format: 'txt', offset: order * 3 },
        end: { schemaVersion: 1, format: 'txt', offset: (order + 1) * 3 } })) })
    expect(parseTxtChapterOutline(make(MAX_TXT_CHAPTERS)).chapters).toHaveLength(MAX_TXT_CHAPTERS)
    expect(() => parseTxtChapterOutline(make(MAX_TXT_CHAPTERS + 1))).toThrow()
  })
})
