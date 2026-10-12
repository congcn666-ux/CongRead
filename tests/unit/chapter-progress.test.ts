// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { CHAPTER_PROGRESS_STEP_UNITS, scanTxtChapterCandidates, type ChapterAnalysisOptions } from '../../src/main/services/chapters/candidates'
import { selectTxtChapterCandidates } from '../../src/main/services/chapters/scoring'
import { analyzeTxtChapters } from '../../src/main/services/chapters/outline'
import { CHAPTER_CORPUS } from '../fixtures/chapters/corpus'

describe('F01-05C1 扫描进度与工作线程可用的取消探针', () => {
  it.each(CHAPTER_CORPUS)('$id 增加进度后原目录、层级和 UTF-16 范围不变', (fixture) => {
    const text = fixture.lines.join('\n'), progress: Array<[number, number]> = []
    expect(analyzeTxtChapters(text, { reportProgress: (completed, total) => progress.push([completed, total]) }))
      .toEqual(analyzeTxtChapters(text))
    expect(progress[0]).toEqual([0, text.length])
    expect(progress.at(-1)).toEqual([text.length, text.length])
    expect(progress.every(([completed, total]) => total === text.length && completed >= 0 && completed <= total)).toBe(true)
    expect(progress.slice(1).every(([completed], i) => completed > progress[i][0])).toBe(true)
  })

  it('无标题的多兆正文也持续报告进度，消息数量按 64 Ki 单位有界而不是逐行刷屏', () => {
    const text = '自建正文😀\n'.repeat(300_000), calls: number[] = []
    expect(analyzeTxtChapters(text, { reportProgress: (completed) => calls.push(completed) }).chapters).toEqual([])
    expect(calls[0]).toBe(0)
    expect(calls.at(-1)).toBe(text.length)
    expect(calls.length).toBeGreaterThan(2)
    expect(calls.length).toBeLessThanOrEqual(Math.ceil(text.length / CHAPTER_PROGRESS_STEP_UNITS) + 1)
    expect(calls.slice(1, -1).every((value, i) => value - calls[i] >= CHAPTER_PROGRESS_STEP_UNITS)).toBe(true)
  })

  it('超长行后仍保留完整进度和标题坐标，CRLF/emoji 使用原始 UTF-16 单位', () => {
    const body = '😀'.repeat(100_000), text = body + '\r\n第一章 初见\r\n正文', calls: number[] = []
    const result = analyzeTxtChapters(text, { reportProgress: (completed) => calls.push(completed) })
    expect(result.chapters[0].start.offset).toBe(body.length + 2)
    expect(calls).toEqual([0, body.length + 2, text.length])
    expect(result.contentLength).toBe(text.length)
  })

  it.each(['candidates', 'scoring', 'outline'] as const)('%s 在共享原子标志于扫描期改变时及时失败，不返回完整或半份目录', (stage) => {
    const flag = new Int32Array(new SharedArrayBuffer(4)), calls: number[] = []
    const text = '正文\n'.repeat(100_000)
    const options: ChapterAnalysisOptions = {
      signal: { get aborted() { return Atomics.load(flag, 0) !== 0 } },
      reportProgress: (completed) => { calls.push(completed); if (completed >= CHAPTER_PROGRESS_STEP_UNITS) Atomics.store(flag, 0, 1) },
    }
    const operation = () => stage === 'outline' ? analyzeTxtChapters(text, options)
      : stage === 'scoring' ? [...selectTxtChapterCandidates(text, options)] : [...scanTxtChapterCandidates(text, options)]
    expect(operation).toThrowError(expect.objectContaining({ code: 'CANCELLED', message: '章节分析已取消。' }))
    expect(calls.length).toBe(2)
    expect(calls.at(-1)).toBeLessThan(text.length)
  })

  it.each(['', '第一章 起点', '仅正文\n'])('初始或 EOF 回调取消 %j 也不能伪装为正常完成', (text) => {
    for (const phase of ['initial', 'EOF']) {
      const controller = new AbortController()
      expect(() => analyzeTxtChapters(text, { signal: controller.signal, reportProgress: (completed, total) => {
        if (phase === 'initial' || completed === total) controller.abort()
      } })).toThrowError(expect.objectContaining({ code: 'CANCELLED' }))
    }
  })

  it('冻结最终目录期间也读取取消探针，不发布已经过期的计算结果', () => {
    let reads = 0
    const text = '第一章 初见\n\n第二章 后续\n正文'
    const controller = new AbortController()
    let afterScan = false
    expect(() => analyzeTxtChapters(text, {
      signal: { get aborted() { if (afterScan && ++reads === 4) controller.abort(); return controller.signal.aborted } },
      reportProgress: (completed, total) => { if (completed === total) afterScan = true },
    })).toThrowError(expect.objectContaining({ code: 'CANCELLED' }))
    expect(reads).toBe(4)
  })

  it('开始前取消不报告进度；回调故障与非法回调明确失败且不吞异常', () => {
    const controller = new AbortController(); controller.abort()
    let calls = 0
    expect(() => analyzeTxtChapters('正文', { signal: controller.signal, reportProgress: () => calls++ })).toThrow()
    expect(calls).toBe(0)
    const failure = new Error('reporter failed')
    expect(() => analyzeTxtChapters('第一章 起点', { reportProgress: () => { throw failure } })).toThrow(failure)
    expect(() => analyzeTxtChapters('正文', { reportProgress: 1 as unknown as ChapterAnalysisOptions['reportProgress'] }))
      .toThrowError(expect.objectContaining({ code: 'INVALID_REQUEST' }))
  })
})
