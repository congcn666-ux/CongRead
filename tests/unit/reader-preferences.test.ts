import { describe, expect, it } from 'vitest'
import { DEFAULT_READER_SETTINGS, type ReaderSettings } from '../../src/shared/models'
import {
  hasBookPreferencesOverride,
  isBookPreferencesOverride,
  mergeBookPreferencesOverride,
  normalizeBookPreferencesOverride,
  resolveEffectiveReaderPreferences,
  type BookPreferencesOverride,
} from '../../src/shared/reader-preferences'

describe('Q25-01 阅读偏好默认值与单书覆盖优先级契约', () => {
  it('未设置单书覆盖时完整继承全局设置；全局缺失时回落内置默认', () => {
    const globalSettings: ReaderSettings = {
      ...DEFAULT_READER_SETTINGS,
      themeMode: 'sepia',
      fontFamily: '思源宋体',
      fontSize: 22,
      lineHeight: 2.0,
      contentWidth: 680,
      readingMode: 'scroll',
    }
    expect(resolveEffectiveReaderPreferences(globalSettings, null)).toEqual(globalSettings)
    expect(resolveEffectiveReaderPreferences(globalSettings, {})).toEqual(globalSettings)
    expect(hasBookPreferencesOverride(null)).toBe(false)
    expect(hasBookPreferencesOverride({})).toBe(false)
  })

  it('单书覆盖字段严格优先于全局默认，未覆盖字段继续继承全局', () => {
    const globalSettings: ReaderSettings = {
      ...DEFAULT_READER_SETTINGS,
      themeMode: 'dark',
      fontFamily: '思源宋体',
      fontSize: 20,
      lineHeight: 1.8,
      paragraphSpacing: 1.2,
      contentWidth: 760,
      textAlign: 'left',
      readingMode: 'scroll',
    }
    const override: BookPreferencesOverride = {
      fontFamily: '楷体',
      readingMode: 'paged',
      fontSize: 26,
    }
    const effective = resolveEffectiveReaderPreferences(globalSettings, override)
    expect(effective).toEqual({
      ...globalSettings,
      fontFamily: '楷体',
      fontSize: 26,
      readingMode: 'paged',
    })
    expect(hasBookPreferencesOverride(override)).toBe(true)
  })

  it('单书显式覆盖 fontFamily: null 时回退系统默认字体，不被全局字体反盖', () => {
    const globalSettings: ReaderSettings = {
      ...DEFAULT_READER_SETTINGS,
      fontFamily: '思源宋体',
    }
    const effective = resolveEffectiveReaderPreferences(globalSettings, { fontFamily: null })
    expect(effective.fontFamily).toBeNull()
    expect(hasBookPreferencesOverride({ fontFamily: null })).toBe(true)
  })

  it('校验与合并严格拒绝未知键、越界值和非法类型，空合并自动归一为 null', () => {
    expect(isBookPreferencesOverride({ fontFamily: '仿宋', readingMode: 'paged' })).toBe(true)
    expect(isBookPreferencesOverride({ fontSize: 14, contentWidth: 1600, textAlign: 'justify' })).toBe(true)
    expect(isBookPreferencesOverride({ fontSize: 99 })).toBe(false)
    expect(isBookPreferencesOverride({ readingMode: 'fixed' })).toBe(false)
    expect(isBookPreferencesOverride({ themeMode: 'dark' })).toBe(false)
    expect(isBookPreferencesOverride({ extra: true })).toBe(false)
    expect(isBookPreferencesOverride([])).toBe(false)
    expect(isBookPreferencesOverride(null)).toBe(false)

    const merged = mergeBookPreferencesOverride(
      { fontFamily: '楷体', fontSize: 24 },
      { readingMode: 'paged', fontSize: 28 },
    )
    expect(merged).toEqual({ fontFamily: '楷体', fontSize: 28, readingMode: 'paged' })
    expect(mergeBookPreferencesOverride({ fontFamily: '楷体' }, null)).toBeNull()
    expect(normalizeBookPreferencesOverride({ fontFamily: '楷体', fontSize: 999, readingMode: 'paged' })).toEqual({
      fontFamily: '楷体',
      readingMode: 'paged',
    })
  })
})
