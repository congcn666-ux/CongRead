// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { analyzeTxtChapters, MAX_TXT_CHAPTERS } from '../../src/main/services/chapters/outline'
import { CHAPTER_CORPUS, type ChapterCorpusCase } from '../fixtures/chapters/corpus'
function offset(sample: ChapterCorpusCase, line: number, title: string) {
  return sample.lines.slice(0, line - 1).reduce((sum, value) => sum + value.length + 1, 0) + sample.lines[line - 1]!.indexOf(title)
}

describe('F01-04 稳定层级与半开章节范围', () => {
  it.each(CHAPTER_CORPUS)('$id 的真实层级/父项/顺序/范围完整回归人工期望', (sample) => {
    const text = sample.lines.join('\n'), outline = analyzeTxtChapters(text)
    expect(outline).toMatchObject({ ruleVersion: 1, contentLength: text.length })
    expect(outline.chapters).toHaveLength(sample.expected.length)
    sample.expected.forEach((expected, order) => {
      const next = sample.expected.slice(order + 1).find((entry) => entry.level <= expected.level)
      expect(outline.chapters[order]).toMatchObject({ title: expected.title, kind: expected.kind, level: expected.level, order,
        parentOrder: expected.parentLine === null ? null : sample.expected.findIndex((parent) => parent.line === expected.parentLine),
        start: { schemaVersion: 1, format: 'txt', offset: offset(sample, expected.line, expected.title) },
        end: { schemaVersion: 1, format: 'txt', offset: next ? offset(sample, next.line, next.title) : text.length } })
    })
    expect(analyzeTxtChapters(text)).toEqual(outline)
    expect(Object.isFrozen(outline)).toBe(true); expect(Object.isFrozen(outline.chapters)).toBe(true)
    for (const chapter of outline.chapters) {
      expect(Object.isFrozen(chapter)).toBe(true); expect(Object.isFrozen(chapter.start)).toBe(true); expect(Object.isFrozen(chapter.end)).toBe(true)
    }
  })
  it('卷范围包含子章，章在下一个同级/更高标题处结束；最后一卷/章覆盖至 EOF', () => {
    const text = '第一卷 开始\n第一章 清晨\n正文\n第二章 夜晚\n正文\n第二卷 后来\n第一章 再出发\n尾文'
    const { chapters } = analyzeTxtChapters(text)
    expect(chapters.map((entry) => [entry.level, entry.parentOrder, entry.number])).toEqual([[0, null, 1], [1, 0, 1], [1, 0, 2], [0, null, 2], [1, 3, 1]])
    expect(chapters[0]!.end).toEqual(chapters[3]!.start)
    expect(chapters[1]!.end).toEqual(chapters[2]!.start); expect(chapters[2]!.end).toEqual(chapters[3]!.start)
    expect(chapters[3]!.end.offset).toBe(text.length); expect(chapters[4]!.end.offset).toBe(text.length)
  })
  it('编号跳跃/倒序/重复不重排原文，不按数字猜测或删除真实标题', () => {
    const text = '第9章 九\n正文\n第2章 二\n正文\n第2章 又二\n正文'
    expect(analyzeTxtChapters(text).chapters.map((item) => [item.number, item.order])).toEqual([[9, 0], [2, 1], [2, 2]])
  })
  it('空目录合法，只有卷也合法，无子章时卷范围仍到 EOF', () => {
    expect(analyzeTxtChapters('普通正文，没有可识别的标题。').chapters).toEqual([])
    const text = '卷一 起点\n纯正文', outline = analyzeTxtChapters(text)
    expect(outline.chapters).toHaveLength(1)
    expect(outline.chapters[0]).toMatchObject({ level: 0, parentOrder: null, start: { offset: 0 }, end: { offset: text.length } })
  })
  it('章节数量上限明确失败而非截断，恰好上限可分析，原输入不修改', () => {
    expect(MAX_TXT_CHAPTERS).toBe(20_000)
    const text = '第1章 标题\n正文\n'.repeat(MAX_TXT_CHAPTERS), outline = analyzeTxtChapters(text)
    expect(outline.chapters).toHaveLength(MAX_TXT_CHAPTERS)
    expect(outline.chapters.at(-1)!.end.offset).toBe(text.length)
    expect(() => analyzeTxtChapters(text + '第2章 标题')).toThrow('章节数量超过分析上限。')
    expect(text).toBe('第1章 标题\n正文\n'.repeat(MAX_TXT_CHAPTERS))
  })
  it('取消不交付半份目录，重新分析仍确定且不受旧任务状态影响', () => {
    const controller = new AbortController(); controller.abort()
    expect(() => analyzeTxtChapters('第一章 起点', { signal: controller.signal })).toThrow('章节分析已取消。')
    expect(analyzeTxtChapters('第一章 起点').chapters).toHaveLength(1)
  })
})

it('Q19 跨卷重置章号保留各卷父项、顺序及 UTF-16 跳转位置', () => {
  const headings = ['第一卷 雾港', '第一章 潮起', '第二章 夜渡', '第二卷 灯岛', '第一章 登岸', '第二章 归航']
  const text = headings.map(title => '　　' + title + '\n\n罗盘🧭依然向北。\n\n').join('')
  const { chapters } = analyzeTxtChapters(text)
  expect(chapters.map(chapter => chapter.title)).toEqual(headings)
  expect(chapters.map(chapter => chapter.parentOrder)).toEqual([null, 0, 0, null, 3, 3])
  for (const chapter of chapters) {
    expect(text.slice(chapter.start.offset, chapter.start.offset + chapter.title.length)).toBe(chapter.title)
  }
  expect(chapters[0].end.offset).toBe(chapters[3].start.offset)
})
