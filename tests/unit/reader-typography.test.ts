import { describe, expect, it } from 'vitest'
import { clampFontSize } from '../../src/shared/models'
import {
  DEFAULT_READER_TYPOGRAPHY,
  isReaderTypography,
  normalizeReaderTypography,
} from '../../src/shared/reader-typography'

const custom = {
  fontFamily: '思源宋体',
  fontSize: 23,
  lineHeight: 2.2,
  paragraphSpacing: 1.5,
  contentWidth: 900,
  textAlign: 'justify',
} as const

describe('Reader 排版模型', () => {
  it.each([[undefined], [null], [[]], [20], [{}]])('对缺少排版设置的值 %j 使用默认值', (input) => {
    const normalized = normalizeReaderTypography(input)
    expect(normalized).toEqual({
      fontFamily: null,
      fontSize: 20,
      lineHeight: 1.8,
      paragraphSpacing: 1,
      contentWidth: 760,
      textAlign: 'left',
    })
    expect(isReaderTypography(normalized)).toBe(true)
  })

  it('保留部分设置中的合法字段并补齐缺失项', () => {
    const input = { fontFamily: 'Noto Serif', paragraphSpacing: 0, themeMode: 'sepia' }
    expect(normalizeReaderTypography(input)).toEqual({
      ...DEFAULT_READER_TYPOGRAPHY,
      fontFamily: 'Noto Serif',
      paragraphSpacing: 0,
    })
    expect(isReaderTypography(input)).toBe(false)
  })

  it.each([
    custom,
    { fontFamily: '宋', fontSize: 14, lineHeight: 1, paragraphSpacing: 0, contentWidth: 320, textAlign: 'left' },
    { fontFamily: '字'.repeat(200), fontSize: 34, lineHeight: 3, paragraphSpacing: 4, contentWidth: 1600, textAlign: 'justify' },
    { ...custom, fontFamily: null },
  ])('接受合法值和边界 %j', (input) => {
    expect(isReaderTypography(input)).toBe(true)
    expect(normalizeReaderTypography(input)).toEqual(input)
  })

  it.each([
    ['fontFamily', '', '字'.repeat(201), 100],
    ['fontSize', 13, 35, 23.5, '24'],
    ['lineHeight', 0.9, 3.1, Number.NaN, Number.POSITIVE_INFINITY, '2'],
    ['paragraphSpacing', -0.1, 4.1, Number.NEGATIVE_INFINITY, null],
    ['contentWidth', 319, 1601, 900.5, '900'],
    ['textAlign', 'center', 'JUSTIFY', null],
  ] as const)('仅回退非法的 %s 字段', (field, ...invalidValues) => {
    for (const value of invalidValues) {
      const input = { ...custom, [field]: value }
      expect(isReaderTypography(input)).toBe(false)
      expect(normalizeReaderTypography(input)).toEqual({ ...custom, [field]: DEFAULT_READER_TYPOGRAPHY[field] })
    }
  })

  it('保留既有字号取整和夹限行为', () => {
    expect(clampFontSize(23.5)).toBe(24)
    expect(clampFontSize(100)).toBe(34)
    expect(normalizeReaderTypography({ fontSize: 23.5 }).fontSize).toBe(20)
    expect(normalizeReaderTypography({ fontSize: 100 }).fontSize).toBe(20)
  })
})
