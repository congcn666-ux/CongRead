import { describe, expect, it } from 'vitest'
import { relocateEncodingAnchors } from '../../src/main/services/encoding-relocation'
import type { EncodingAnchor } from '../../src/shared/encoding'
import { createTxtLocator, relocateTextQuote, type TextQuote } from '../../src/shared/locator'

function anchor(id: string, kind: EncodingAnchor['kind'], start: number, end?: number, quote?: TextQuote): EncodingAnchor {
  return { id, kind, start: createTxtLocator(start, 1000, quote),
    end: end === undefined ? null : createTxtLocator(end, 1000), orphaned: false }
}

describe('重新解码后的 TextQuote 迁移', () => {
  it('保持输入顺序，无引用的首尾点跟随正文边界，显式引用仍需查找', () => {
    expect(relocateEncodingAnchors('旧文', '新😀旧文', [
      anchor('z', 'bookmark', 2), anchor('', 'progress', 0), anchor('a', 'bookmark', 0, undefined, { exact: '旧文' }),
    ])).toEqual([
      { id: 'z', kind: 'bookmark', status: 'found', confidence: 1, start: 5, end: null },
      { id: '', kind: 'progress', status: 'found', confidence: 1, start: 0, end: null },
      { id: 'a', kind: 'bookmark', status: 'found', confidence: 0.5, start: 3, end: null },
    ])
  })

  it('正文未变时保留重复文本中的原位置，空文起点同样有效', () => {
    const text = '重复'.repeat(100)
    expect(relocateEncodingAnchors(text, text, [anchor('a', 'underline', 80, 100)]))
      .toMatchObject([{ status: 'found', confidence: 1, start: 80, end: 100 }])
    expect(relocateEncodingAnchors('', '', [anchor('', 'progress', 0)]))
      .toMatchObject([{ status: 'found', confidence: 1, start: 0 }])
  })

  it('未保存引用时仅取本行片段，后一行的乱码变化不阻止迁移', () => {
    expect(relocateEncodingAnchors('abc target\n乱码', '😀abc target\n正文', [anchor('', 'progress', 4)]))
      .toMatchObject([{ status: 'found', confidence: 0.75, start: 6, end: null }])
  })

  it('按已存引用的上下文区分重复内容，保留唯一低置信命中的评分', () => {
    const point = anchor('a', 'bookmark', 2, undefined, { exact: '甲', prefix: '前', suffix: '后' })
    expect(relocateEncodingAnchors('序前甲后文', '甲甲前甲后', [point]))
      .toMatchObject([{ status: 'found', confidence: 1, start: 3 }])
    expect(relocateEncodingAnchors('序前甲后文', '仅甲字', [point]))
      .toMatchObject([{ status: 'found', confidence: 0.5, start: 1 }])
  })

  it('半开范围完整匹配，拒绝把两个端点之间已经变化的文本当作原批注', () => {
    const range = anchor('n', 'note', 1, 6)
    expect(relocateEncodingAnchors('前甲😀乙丙后', '😀前甲😀乙丙后', [range]))
      .toMatchObject([{ status: 'found', confidence: 1, start: 3, end: 8 }])
    expect(relocateEncodingAnchors('前甲😀乙丙后', '前甲😀乙丙后前甲😀乙丙后', [range]))
      .toMatchObject([{ status: 'ambiguous', confidence: 1, start: null, end: null }])
    expect(relocateEncodingAnchors('前甲😀乙丙后', '前甲😀丁丙后', [range]))
      .toMatchObject([{ status: 'missing', confidence: 0, start: null, end: null }])
  })

  it('代理对内部锚点以完整字符匹配，仍按原 UTF-16 相对偏移返回', () => {
    const anchors = [anchor('a', 'highlight', 1, 4), anchor('b', 'bookmark', 1)]
    expect(relocateEncodingAnchors('😀甲😀', '前😀甲😀', anchors))
      .toMatchObject([{ status: 'found', start: 2, end: 5 }, { status: 'found', start: 2, end: null }])
    expect(relocateEncodingAnchors('😀甲😀', '😀甲😁', anchors)[0].status).toBe('missing')
  })

  it('孤立、越界、无效范围及不符原文的引用均不误配', () => {
    const anchors = [
      { ...anchor('a', 'bookmark', 0), orphaned: true }, anchor('b', 'bookmark', 4),
      anchor('c', 'note', 1, 1), anchor('d', 'highlight', 2, 1), anchor('e', 'underline', 1, 4),
      anchor('f', 'bookmark', 0, undefined, { exact: '错' }),
    ]
    expect(relocateEncodingAnchors('原文', '错原文', anchors)).toEqual(anchors.map(({ id, kind }) =>
      ({ id, kind, status: 'missing', confidence: 0, start: null, end: null })))
  })
})

describe('密集引用候选', () => {
  it('默认返回全部重叠命中且不会栈溢出，迁移只需确认歧义', () => {
    const text = 'a'.repeat(250_001)
    const result = relocateTextQuote(text, { exact: 'aa' })
    expect(result.status === 'ambiguous' && result.offsets.length).toBe(250_000)
    expect(relocateTextQuote(text, { exact: 'aa' }, 2))
      .toEqual({ status: 'ambiguous', offsets: [0, 1], confidence: 0.5 })
    expect(relocateEncodingAnchors('aaa', text, [anchor('', 'progress', 1)]))
      .toMatchObject([{ status: 'ambiguous', confidence: 0.75, start: null, end: null }])
  })

  it('候选限额不会漏掉后续分数更高的命中', () => {
    expect(relocateTextQuote('a'.repeat(200_000) + 'ba!', { exact: 'a', prefix: 'b', suffix: '!' }, 2))
      .toEqual({ status: 'found', offset: 200_001, confidence: 1 })
    expect(() => relocateTextQuote('aa', { exact: 'a' }, 1)).toThrow()
  })
})

it('批量定位与逐项扫描一致，包括重叠、并列、代理对与高频前缀回退', () => {
  const before = '重复'.repeat(3000) + '🌊海上日出🌊海上日出🌊海上日落' + '重复'.repeat(3000)
  const after = '开篇😀' + before.replace('日落', '黄昏')
  const anchors = Array.from({ length: 96 }, (_, i) => {
    const offset = i < 32 ? 300 + i : 6000 + (i % 18)
    return anchorForBatch(i, offset)
  })
  function anchorForBatch(i: number, offset: number): EncodingAnchor {
    return { id: String(i), kind: 'note', start: createTxtLocator(offset, before.length),
      end: createTxtLocator(offset + 4 + i % 5, before.length), orphaned: i % 13 === 0 }
  }
  expect(relocateEncodingAnchors(before, after, anchors)).toEqual(
    anchors.flatMap(item => relocateEncodingAnchors(before, after, [item])))
})

it('候选片段不在开头时排除负起点，保持上下文评分和重叠命中顺序', () => {
  const before = '甲乙'.repeat(3000) + '甲乙甲乙🌊唯一。甲乙甲乙🌊唯一。'
  const after = '🌊唯一。' + before
  const entries: EncodingAnchor[] = Array.from({ length: 12 }, (_, i) => ({
    id: String(i), kind: 'bookmark', orphaned: false, end: null,
    start: createTxtLocator(6000 + i % 2 * 9, before.length, { exact: '甲乙甲乙🌊唯一' }),
  }))
  expect(relocateEncodingAnchors(before, after, entries)).toEqual(
    entries.flatMap(item => relocateEncodingAnchors(before, after, [item])))
})
