import type { SqliteChaptersRepository } from '../../db/chapters-repository'
import { captureChapterSearchSources, type ChapterSearchSources } from './chapter-sources'
import type { Tag } from '../../../shared/domain'
import type { SearchBookmark, SearchMark } from './annotation-sources'

const MAX_RETAINED_BOOKS = 4

/** Main-only bounded immutable snapshots. No token is derived from search-cache metadata. */
export function createChapterSearchSourceReader(repository: Pick<SqliteChaptersRepository,
  'getReadRevision' | 'getSnapshot' | 'getPage' | 'withReadSnapshot'> & Partial<Pick<SqliteChaptersRepository, 'getSearchPage'>>,
  marks?: (bookId: string) => readonly SearchMark[], tags?: (bookId: string) => readonly Tag[],
  bookmarks?: (bookId: string) => readonly SearchBookmark[], author?: (bookId: string) => string | null): (bookId: string) => ChapterSearchSources {
  const retained = new Map<string, ChapterSearchSources>()
  let revision: string | undefined
  return (bookId) => {
    const before = repository.getReadRevision()
    if (revision !== before) { retained.clear(); revision = before }
    const existing = retained.get(bookId)
    if (existing) {
      retained.delete(bookId); retained.set(bookId, existing)
      return existing
    }
    const captured = captureChapterSearchSources(repository, bookId, marks, tags, bookmarks, author)
    const after = repository.getReadRevision()
    if (after === before) {
      retained.set(bookId, captured)
      while (retained.size > MAX_RETAINED_BOOKS) retained.delete(retained.keys().next().value!)
    } else { retained.clear(); revision = after }
    return captured
  }
}
