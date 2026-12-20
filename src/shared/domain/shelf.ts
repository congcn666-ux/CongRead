import type { BookRecord, BookStatus } from './book'

export interface ShelfBook extends Pick<BookRecord, 'id' | 'title' | 'author' | 'status' | 'importedAt' | 'lastReadAt'> {
  coverAssetId?: string
  percentage: number
  tagIds: readonly string[]
}

export interface TrashBook extends Pick<BookRecord, 'id' | 'title' | 'author'> {
  deletedAt: string
}

export interface ShelfQuery {
  statuses: readonly BookStatus[]
  tags: readonly string[] | 'untagged'
  sort: 'title' | 'author' | 'percentage' | 'importedAt' | 'lastReadAt'
  direction: 'asc' | 'desc'
}

export const DEFAULT_SHELF_QUERY: ShelfQuery = { statuses: [], tags: [], sort: 'lastReadAt', direction: 'desc' }
const byName = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })

/** Filtering never mutates the book order used by the reader or the import queue. */
export function queryShelf<T extends ShelfBook>(books: readonly T[], query: ShelfQuery = DEFAULT_SHELF_QUERY): T[] {
  const { statuses, tags, sort, direction } = query
  const sign = direction === 'asc' ? 1 : -1
  const selected = books.filter(book => (!statuses.length || statuses.includes(book.status)) &&
    (tags === 'untagged' ? !book.tagIds.length : tags.every(id => book.tagIds.includes(id))))
  const timestamps = sort === 'importedAt' || sort === 'lastReadAt'
    ? new Map(selected.map(book => [book.id, Date.parse(sort === 'importedAt' ? book.importedAt : (book.lastReadAt ?? book.importedAt))]))
    : null
  return selected.sort((a, b) => {
    let primary: number
    switch (sort) {
      case 'title': primary = byName.compare(a.title, b.title); break
      case 'author':
        if (!a.author !== !b.author) return a.author ? -1 : 1
        primary = byName.compare(a.author ?? '', b.author ?? '')
        break
      case 'percentage': primary = a.percentage - b.percentage; break
      case 'importedAt':
      case 'lastReadAt':
        primary = timestamps!.get(a.id)! - timestamps!.get(b.id)!
        break
    }
    return primary * sign || byName.compare(a.title, b.title) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  })
}
