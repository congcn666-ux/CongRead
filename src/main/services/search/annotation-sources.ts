import { createHash } from 'node:crypto'
import { createTxtLocator } from '../../../shared/locator'
import type { ChapterSearchSources } from './chapter-sources'

export interface SearchMark {
  id: string
  quote: string
  note: string | null
  offset: number
  orphaned: boolean
}

export interface SearchBookmark {
  id: string
  quote: string
  offset: number
  orphaned: boolean
}

/** Keep excerpts separate from notes so a search cannot match across their boundary. */
export function withAnnotationSources(chapters: ChapterSearchSources, marks: readonly SearchMark[]): ChapterSearchSources {
  const documents: ChapterSearchSources['documents'][number][] = []
  const digest = createHash('sha256').update(chapters.revision)
  for (const mark of marks) {
    const locator = Object.freeze(createTxtLocator(mark.orphaned ? 0 : mark.offset, chapters.contentLength))
    const key = createHash('sha256').update(mark.id).digest('hex')
    for (const field of ['quote', 'note'] as const) {
      const text = mark[field]
      if (text === null) continue
      const id = (mark.orphaned ? 'orphan:' : 'mark:') + field + ':' + key
      digest.update(JSON.stringify([id, text, locator.offset]))
      documents.push(Object.freeze({ field: 'note', source: Object.freeze({ id, bookId: chapters.bookId, text, locator }) }))
    }
  }
  return Object.freeze({ ...chapters, marks: Object.freeze(documents),
    revision: documents.length ? digest.digest('hex') : chapters.revision })
}

export function withBookmarkSources(chapters: ChapterSearchSources, bookmarks: readonly SearchBookmark[]): ChapterSearchSources {
  const documents: ChapterSearchSources['documents'][number][] = []
  const digest = createHash('sha256').update(chapters.revision)
  for (const bookmark of bookmarks) {
    const text = bookmark.quote
    if (!text.trim()) continue
    const locator = Object.freeze(createTxtLocator(bookmark.orphaned ? 0 : bookmark.offset, chapters.contentLength))
    const key = createHash('sha256').update(bookmark.id).digest('hex')
    const id = (bookmark.orphaned ? 'orphan:' : 'bookmark:') + key
    digest.update(JSON.stringify([id, text, locator.offset]))
    documents.push(Object.freeze({ field: 'bookmark', source: Object.freeze({ id, bookId: chapters.bookId, text, locator }) }))
  }
  return Object.freeze({ ...chapters, bookmarks: Object.freeze(documents),
    revision: documents.length ? digest.digest('hex') : chapters.revision })
}
