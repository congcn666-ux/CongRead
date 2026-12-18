import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import type { EncodingAnchor } from '../../shared/encoding'
import { createTxtLocator, deserializeTxtLocator, serializeTxtLocator } from '../../shared/locator'
import { calculatePercentage, type Book } from '../../shared/models'
import type { EncodingMigration } from '../services/encoding-migration'
import { AppError } from '../services/errors'
import type { SearchBookmark, SearchMark } from '../services/search/annotation-sources'
import { hiddenState } from './chapter-hidden-facts'
import { readChapterSnapshot, type ReplaceTxtChaptersInput, type SqliteChaptersRepository } from './chapters-repository'
import { currentChapter, readSearchBookmarks, readSearchMarks } from './annotations-repository'
import type { DatabaseConnection } from './connection'

function readAnchors(db: DatabaseSync, id: string): EncodingAnchor[] {
  const anchors: EncodingAnchor[] = []
  const progress = db.prepare('SELECT locator_json FROM reading_progress WHERE book_id = ?').get(id)
  if (progress) {
    const start = deserializeTxtLocator(String(progress.locator_json))
    if (start.offset || start.quote) anchors.push({ id: '', kind: 'progress', start, end: null, orphaned: false })
  }
  const rows = db.prepare(`SELECT id, kind, start_locator_json, end_locator_json, orphaned
    FROM annotations WHERE book_id = ? ORDER BY id`).iterate(id)
  for (const row of rows) {
    anchors.push({ id: String(row.id), kind: row.kind as EncodingAnchor['kind'], orphaned: row.orphaned === 1,
      start: deserializeTxtLocator(String(row.start_locator_json)),
      end: row.end_locator_json === null ? null : deserializeTxtLocator(String(row.end_locator_json)) })
  }
  return anchors
}

function applyMigration(db: DatabaseSync, book: Book, migration: EncodingMigration) {
  const { id, contentLength } = book
  const locator = (offset: number) => serializeTxtLocator(createTxtLocator(offset, contentLength))
  const snapshot = readChapterSnapshot(db, id)
  // Free old positions inside the transaction so two bookmarks can exchange offsets.
  db.prepare(`UPDATE annotations SET start_locator_json = json_remove(start_locator_json, '$.offset')
    WHERE book_id = ? AND kind = 'bookmark'`).run(id)
  const orphan = db.prepare(`UPDATE annotations SET orphaned = 1, chapter_id = NULL, start_locator_json = ?
    WHERE book_id = ? AND id = ?`)
  const move = db.prepare(`UPDATE annotations SET orphaned = 0, start_locator_json = ?, end_locator_json = ?,
    chapter_id = ?, chapter_title = ?, quote = coalesce(?, quote) WHERE book_id = ? AND id = ?`)
  migration.matches.forEach(({ id: key, kind, start, end }, index) => {
    if (kind === 'progress') {
      const offset = start ?? 0
      db.prepare('UPDATE reading_progress SET locator_json = ?, percentage = ? WHERE book_id = ?')
        .run(locator(offset), calculatePercentage(offset, contentLength), id)
    } else if (start === null) {
      orphan.run(serializeTxtLocator(migration.anchors[index].start), id, key)
    } else {
      const chapter = currentChapter(db, snapshot, start)
      move.run(locator(start), end === null ? null : locator(end), chapter?.id ?? null, chapter?.title ?? null,
        migration.excerpts.get(key) ?? null, id, key)
    }
  })
}

export class SqliteEncodingRepository {
  constructor(private readonly connection: DatabaseConnection, private readonly chapters: SqliteChaptersRepository) {}

  hidden(book: Book) {
    return this.connection.transaction(db => {
      const { revision } = hiddenState(db, book.id)
      const rows = db.prepare('SELECT start_offset FROM chapter_hidden_choices WHERE book_id = ? AND content_hash = ?')
        .all(book.id, book.contentHash)
      return { revision, offsets: new Set(rows.map(row => Number(row.start_offset))) }
    }, 'deferred')
  }

  migrationSource(id: string) {
    return this.connection.transaction(db => ({
      anchors: readAnchors(db, id),
      marks: readSearchMarks(db, id),
      bookmarks: readSearchBookmarks(db, id),
    }), 'deferred')
  }

  commit(current: Book, next: Book, chapters: ReplaceTxtChaptersInput, hiddenRevision: number,
    migration: EncodingMigration, stagedMarks: readonly SearchMark[], publish: () => void,
    stagedBookmarks?: readonly SearchBookmark[]) {
    const replace = this.chapters.prepareReplacement(chapters)
    const id = current.id
    this.connection.transaction(db => {
      if (next.id !== id || chapters.bookId !== id || chapters.contentHash !== next.contentHash ||
        hiddenState(db, id).revision !== hiddenRevision) throw new AppError('CANCELLED', '目录已变化，请重试。')
      if (db.prepare('SELECT 1 FROM books WHERE content_hash = ? AND id != ?').get(next.contentHash, id)) {
        throw new AppError('DUPLICATE_BOOK', '解码后的内容与书库中的另一本书相同。')
      }
      if (!isDeepStrictEqual(readAnchors(db, id), migration.anchors)) {
        throw new AppError('CANCELLED', '阅读进度或批注已变化，请重新确认。')
      }
      const updated = db.prepare(`UPDATE books SET source_encoding = ?, content_hash = ?, content_length = ?
        WHERE id = ? AND format = 'txt' AND deleted_at IS NULL AND content_hash = ? AND source_encoding = ? AND title = ?`)
        .run(next.sourceEncoding, next.contentHash, next.contentLength, id, current.contentHash, current.sourceEncoding, current.title)
      if (updated.changes !== 1) throw new AppError('CANCELLED', '书籍已变化，请重试。')
      replace(db)
      applyMigration(db, next, migration)
      if (!isDeepStrictEqual(readSearchMarks(db, id), stagedMarks) ||
        (stagedBookmarks !== undefined && !isDeepStrictEqual(readSearchBookmarks(db, id), stagedBookmarks))) {
        throw new AppError('CANCELLED', '批注已变化，请重新切换编码。')
      }
      publish()
    })
  }
}
