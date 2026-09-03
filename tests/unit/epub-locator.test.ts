import { describe, expect, it } from 'vitest'
import {
  LOCATOR_SCHEMA_VERSION,
  LocatorValidationError,
  createEpubLocator,
  deserializeEpubLocator,
  serializeEpubLocator,
} from '../../src/shared/locator'

describe('EPUB Locator', () => {
  it('创建并稳定往返 EPUB Locator', () => {
    const locator = createEpubLocator('epubcfi(/6/4!/4/2)', 1, { exact: '正文' })
    expect(deserializeEpubLocator(serializeEpubLocator(locator))).toEqual(locator)
  })

  it('拒绝空 CFI 和负 spineIndex', () => {
    expect(() => createEpubLocator('  ', 0)).toThrow(LocatorValidationError)
    expect(() => createEpubLocator('epubcfi(/6/2)', -1)).toThrow(LocatorValidationError)
  })

  it('拒绝未知字段和未知版本', () => {
    expect(() => deserializeEpubLocator(JSON.stringify({
      schemaVersion: LOCATOR_SCHEMA_VERSION,
      format: 'epub',
      cfi: 'epubcfi(/6/2)',
      spineIndex: 0,
      href: 'chapter.xhtml',
    }))).toThrow(LocatorValidationError)
    expect(() => deserializeEpubLocator(JSON.stringify({
      schemaVersion: 999,
      format: 'epub',
      cfi: 'epubcfi(/6/2)',
      spineIndex: 0,
    }))).toThrow(LocatorValidationError)
  })
})
