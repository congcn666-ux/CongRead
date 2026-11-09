import type { DatabaseSync } from 'node:sqlite'
import { MAX_TXT_CHAPTERS } from '../services/chapters/outline'
import { readChapterSnapshot, readStoredChapters } from './chapters-repository'
import { StorageError } from './connection'

/** Runs once inside v4's DDL transaction. No body reads, SQL UDF or unbounded result array. */
export function migrateHiddenChapterChoices(database: DatabaseSync): void {
  let after = ''
  for (;;) {
    const books = database.prepare(`SELECT DISTINCT book_id FROM chapters
      WHERE hidden = 1 AND book_id > ? ORDER BY book_id LIMIT 128`).all(after)
    if (books.length === 0) return
    for (const row of books) {
      if (typeof row.book_id !== 'string' || row.book_id <= after) throw new StorageError('CORRUPT')
      const book = readChapterSnapshot(database, row.book_id)
      if (book.format !== 'txt' || !book.analysis) throw new StorageError('CORRUPT')
      const chapters = readStoredChapters(database, book, null, true, MAX_TXT_CHAPTERS + 1)
      if (chapters.length !== book.analysis.chapterCount || chapters.some((chapter, index) =>
        chapter.order !== index || (index > 0 && chapter.start.offset <= chapters[index - 1].start.offset))) throw new StorageError('CORRUPT')
      const insert = database.prepare(`INSERT INTO chapter_hidden_choices
        (book_id, locator_format, content_hash, content_length, start_offset, title, created_at) VALUES (?, 'txt', ?, ?, ?, ?, ?)`)
      for (const chapter of chapters) if (chapter.hidden) {
        insert.run(book.bookId, book.analysis.contentHash, book.analysis.contentLength,
          chapter.start.offset, chapter.title, book.analysis.updatedAt)
      }
      after = row.book_id
    }
  }
}
