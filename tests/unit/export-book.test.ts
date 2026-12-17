import { expect, it } from 'vitest'
import { exportEntries } from '../../src/main/services/export/book'
import type { StoredTxtChapter } from '../../src/main/db/chapters-repository'
import { createTxtLocator } from '../../src/shared/locator'

const locator = (offset: number) => createTxtLocator(offset, 100)
const chapter = (title: string, start: number, end: number, level: 0 | 1): StoredTxtChapter => ({
  title, start: locator(start), end: locator(end), level, id: title, bookId: 'book', hidden: false,
  parentId: level ? '卷' : null, order: start, ruleVersion: 1,
})
const entry = (offset: number, id: string) => ({ offset, record: {
  id, bookId: 'book', kind: 'bookmark' as const, start: locator(offset), end: null, quote: id, note: null,
  createdAt: '2026-12-17T00:00:00.000Z', updatedAt: '2026-12-17T00:00:00.000Z',
} })

it('前言、卷、子章、章末和全文末尾按可见范围归属，完全相同的位置与时间按稳定标识排序', () => {
  const chapters = [chapter('卷', 10, 70, 0), chapter('章', 20, 40, 1), chapter('末卷', 70, 100, 0)]
  const records = [entry(100, 'eof'), entry(10, 'intro'), entry(20, 'b'), entry(0, '前言'), entry(40, 'after'), entry(20, 'a')]
  const projected = exportEntries(records, chapters, 100)
  expect(projected.map(row => [row.quote, row.chapter])).toEqual([
    ['前言', null], ['intro', '卷'], ['a', '章'], ['b', '章'], ['after', '卷'], ['eof', '末卷'],
  ])
})
