import { expect, it } from 'vitest'
import { DEFAULT_SHELF_QUERY, queryShelf, type ShelfBook, type ShelfQuery } from '../../src/shared/domain'

const books: ShelfBook[] = [
  { id: 'a', title: '卷10', author: null, status: 'unread', percentage: 0,
    importedAt: '2026-03-01T00:00:00Z', lastReadAt: null, tagIds: [] },
  { id: 'c', title: '卷2', author: '陈', status: 'finished', percentage: 100,
    importedAt: '2026-02-01T00:00:00Z', lastReadAt: '2026-02-02T00:00:00Z', tagIds: ['文史'] },
  { id: 'b', title: '卷2', author: '张', status: 'reading', percentage: 30,
    importedAt: '2026-01-01T00:00:00Z', lastReadAt: '2026-04-01T00:00:00Z', tagIds: ['文史', '古典'] },
]
const ids = (options: Partial<ShelfQuery>) => queryShelf(books, { ...DEFAULT_SHELF_QUERY, ...options }).map(b => b.id).join('')

it('多状态和多标签交叉筛选，支持无标签和空结果，清除后恢复默认顺序', () => {
  expect(ids({ statuses: ['reading', 'finished'], tags: ['文史'] })).toBe('bc')
  expect(ids({ tags: ['古典', '文史'] })).toBe('b')
  expect(ids({ tags: 'untagged' })).toBe('a')
  expect(ids({ statuses: ['finished'], tags: ['古典'] })).toBe('')
  expect(ids({})).toBe('bac')
  expect(books.map(book => book.id)).toEqual(['a', 'c', 'b'])
})

it.each([
  ['title', 'bca', 'abc'], ['author', 'cba', 'bca'], ['percentage', 'abc', 'cba'],
  ['importedAt', 'bca', 'acb'], ['lastReadAt', 'cab', 'bac'],
] as const)('%s 排序支持双向、数字自然排序、缺失作者置尾与同名稳定排序', (sort, asc, desc) => {
  expect(ids({ sort, direction: 'asc' })).toBe(asc)
  expect(ids({ sort, direction: 'desc' })).toBe(desc)
})
