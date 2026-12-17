import { describe, expect, it } from 'vitest'
import { isBookRecord, normalizeTagName, type BookRecord } from '../../src/shared/domain'
import {
  LOCATOR_SCHEMA_VERSION,
  isTextQuote,
  type Locator,
  type TextQuote,
} from '../../src/shared/locator'

const book: BookRecord = {
  id: 'book-1',
  format: 'txt',
  title: '长夜',
  author: null,
  description: null,
  contentHash: 'abc123',
  sourceEncoding: 'utf-8',
  coverAssetId: null,
  status: 'unread',
  importedAt: '2026-09-03T00:00:00.000Z',
  lastReadAt: null,
  deletedAt: null,
}

describe('V1 共享领域类型', () => {
  it('标签名规范化可重复执行，拒绝非字符串、控制符和不完整的 UTF-16 文本', () => {
    const name = normalizeTagName('　Cafe\u0301 📚　')
    expect(name).toBe('Café 📚')
    expect(normalizeTagName(name)).toBe(name)
    for (const bad of [false, 1, {}, null, '　 ', '分\u2028行', 'a\u0085b', 'a\ud800']) {
      expect(normalizeTagName(bad)).toBeNull()
    }
  })
  it('接受完整的书籍记录与三种带版本 Locator', () => {
    const locators: Locator[] = [
      { schemaVersion: LOCATOR_SCHEMA_VERSION, format: 'txt', offset: 12 },
      { schemaVersion: LOCATOR_SCHEMA_VERSION, format: 'epub', cfi: 'epubcfi(/6/2)', spineIndex: 0 },
      { schemaVersion: LOCATOR_SCHEMA_VERSION, format: 'pdf', pageIndex: 2, x: 0.5, y: 0.25 },
    ]

    expect(isBookRecord(book)).toBe(true)
    expect(locators.map((locator) => locator.format)).toEqual(['txt', 'epub', 'pdf'])
  })

  it('拒绝未知格式、状态和缺失字段的书籍记录', () => {
    expect(isBookRecord({ ...book, format: 'mobi' })).toBe(false)
    expect(isBookRecord({ ...book, status: 'archived' })).toBe(false)
    expect(isBookRecord({ ...book, originalPath: 'C:\\secret.txt' })).toBe(false)
    const { title: _title, ...withoutTitle } = book
    expect(isBookRecord(withoutTitle)).toBe(false)
  })

  it('接受完整引用文本并拒绝空 exact 或错误上下文类型', () => {
    const quote: TextQuote = { exact: '山川', prefix: '看见', suffix: '湖海' }
    expect(isTextQuote(quote)).toBe(true)
    expect(isTextQuote({ exact: '' })).toBe(false)
    expect(isTextQuote({ exact: '山川', prefix: 1 })).toBe(false)
    expect(isTextQuote({ exact: '山川', path: 'C:\\secret.txt' })).toBe(false)
  })
})
