import { closeSync, openSync } from 'node:fs'
import { DatabaseConnection } from '../../src/main/db/connection'
import type { SearchDocument } from '../../src/main/services/search/contracts'
import { SearchRepository, type ChapterIndexBook } from '../../src/main/services/search/repository'

/** Create a new, disposable on-disk FTS fixture. Queries reopen it with normal settings. */
export function seedSearchCache(filename: string, book: ChapterIndexBook, docs: Iterable<SearchDocument>): void {
  closeSync(openSync(filename, 'wx'))
  const conn = new DatabaseConnection(filename, 1000, 'DELETE').open()
  try {
    // Only the fixture writer can skip per-transaction disk flushes. This
    // workload measures reads, and a failed setup discards the entire fixture.
    conn.database.exec('PRAGMA journal_mode = MEMORY; PRAGMA synchronous = OFF')
    new SearchRepository(conn).replaceBook(book, docs)
  } finally {
    conn.close()
  }
}
