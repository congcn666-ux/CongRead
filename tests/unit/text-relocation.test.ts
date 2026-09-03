import { describe, expect, it } from 'vitest'
import { relocateTextQuote } from '../../src/shared/locator'

describe('引用文本重定位', () => {
  it('用 prefix 和 suffix 从重复 exact 中准确定位并给出满置信度', () => {
    const text = '序章：山川入梦。尾声：山川归海。'
    expect(relocateTextQuote(text, {
      exact: '山川',
      prefix: '尾声：',
      suffix: '归海',
    })).toEqual({ status: 'found', offset: 11, confidence: 1 })
  })

  it('上下文无法区分多个命中时返回歧义而不猜测', () => {
    expect(relocateTextQuote('山川与山川', { exact: '山川' })).toEqual({
      status: 'ambiguous',
      offsets: [0, 3],
      confidence: 0.5,
    })
  })

  it('exact 缺失时返回零置信度', () => {
    expect(relocateTextQuote('只有湖海', { exact: '山川', prefix: '见' })).toEqual({
      status: 'missing',
      confidence: 0,
    })
  })

  it('唯一 exact 与提供的上下文矛盾时不返回满置信度', () => {
    expect(relocateTextQuote('序章：山川入梦', {
      exact: '山川',
      prefix: '尾声：',
      suffix: '归海',
    })).toEqual({ status: 'found', offset: 3, confidence: 0.5 })
  })
})
