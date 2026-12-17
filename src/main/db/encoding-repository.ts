import type { Book } from '../../shared/models'
import { AppError } from '../services/errors'
import { hiddenState } from './chapter-hidden-facts'
import type { ReplaceTxtChaptersInput, SqliteChaptersRepository } from './chapters-repository'
import type { DatabaseConnection } from './connection'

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

  commit(current: Book, next: Book, chapters: ReplaceTxtChaptersInput, hiddenRevision: number, publish: () => void) {
    const replace = this.chapters.prepareReplacement(chapters)
    const id = current.id
    this.connection.transaction(db => {
      if (next.id !== id || chapters.bookId !== id || chapters.contentHash !== next.contentHash ||
        hiddenState(db, id).revision !== hiddenRevision) throw new AppError('CANCELLED', '目录已变化，请重试。')
      if (db.prepare('SELECT 1 FROM books WHERE content_hash = ? AND id != ?').get(next.contentHash, id)) {
        throw new AppError('DUPLICATE_BOOK', '解码后的内容与书库中的另一本书相同。')
      }
      if (db.prepare('SELECT 1 FROM annotations WHERE book_id = ? LIMIT 1').get(id) ||
        db.prepare("SELECT 1 FROM reading_progress WHERE book_id = ? AND json_extract(locator_json, '$.offset') != 0").get(id)) {
        throw new AppError('CANCELLED', '请先确认阅读位置的迁移结果。')
      }
      const updated = db.prepare(`UPDATE books SET source_encoding = ?, content_hash = ?, content_length = ?
        WHERE id = ? AND format = 'txt' AND deleted_at IS NULL AND content_hash = ? AND source_encoding = ? AND title = ?`)
        .run(next.sourceEncoding, next.contentHash, next.contentLength, id, current.contentHash, current.sourceEncoding, current.title)
      if (updated.changes !== 1) throw new AppError('CANCELLED', '书籍已变化，请重试。')
      replace(db)
      publish()
    })
  }
}
