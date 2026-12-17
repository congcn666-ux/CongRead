import { useEffect, useState } from 'react'
import type { ShelfBook, Tag } from '../../../shared/domain'
import type { IpcResult, PageRequest, PageResponse } from '../../../shared/ipc'
import type { Book } from '../../../shared/models'

async function pages<T>(read: (request: PageRequest) => Promise<IpcResult<PageResponse<T>>>, signal: AbortSignal) {
  const items: T[] = []
  let cursor: string | null = null
  do {
    const result = await read({ cursor, pageSize: 100 })
    if (!result.ok) throw new Error(result.error.message)
    items.push(...result.value.items)
    cursor = result.value.nextCursor
  } while (cursor && !signal.aborted)
  return items
}

export interface ShelfData {
  books: Map<string, ShelfBook>
  tags: Map<string, Tag>
}

export function useShelf(books: Book[]) {
  const [data, setData] = useState<ShelfData>()
  const [failed, setFailed] = useState(false)
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    setFailed(false)
    setData(undefined)
    if (!books.length) return
    const controller = new AbortController()
    const { library } = window.congRead
    Promise.all([pages(library.shelfPage, controller.signal), pages(library.tagPage, controller.signal)])
      .then(([rows, tags]) => {
        if (!controller.signal.aborted) setData({
          books: new Map(rows.map(row => [row.id, row])), tags: new Map(tags.map(tag => [tag.id, tag])),
        })
      }).catch(() => { if (!controller.signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [books, revision])
  return { data, failed, reload: () => setRevision(n => n + 1), setData }
}
