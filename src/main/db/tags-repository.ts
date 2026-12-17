import { randomUUID } from 'node:crypto'
import { MAX_BOOK_TAGS, normalizeTagName, type Tag } from '../../shared/domain'
import { AppError } from '../services/errors'
import { type DatabaseConnection, StorageError } from './connection'

export class TagConflict extends AppError {
  constructor() { super('INVALID_REQUEST', '同名标签已存在。') }
}

export class SqliteTagsRepository {
  constructor(private readonly connection: DatabaseConnection, private readonly now: () => string) {}

  list(): Tag[] {
    return this.connection.run(db => db.prepare('SELECT id, name FROM tags ORDER BY name COLLATE NOCASE').all()
      .map(({ id, name }) => {
        if (typeof id !== 'string' || typeof name !== 'string') throw new StorageError('CORRUPT')
        return { id, name }
      }))
  }

  create(input: string): Tag {
    return this.save(randomUUID(), input, true)
  }

  rename(id: string, input: string): Tag {
    return this.save(id, input, false)
  }

  private save(id: string, input: string, creating: boolean): Tag {
    const name = normalizeTagName(input)
    if (!name) throw new AppError('INVALID_REQUEST', '标签名需为 1 至 100 个字符，不能包含换行或控制字符。')
    return this.connection.transaction(db => {
      if (db.prepare('SELECT 1 FROM tags WHERE name = ? COLLATE NOCASE AND id != ?').get(name, id)) throw new TagConflict()
      const timestamp = this.now()
      if (creating) {
        db.prepare('INSERT INTO tags(id, name, created_at, updated_at) VALUES (?, ?, ?, ?)').run(id, name, timestamp, timestamp)
      } else {
        const changed = db.prepare('UPDATE tags SET name = ?, updated_at = ? WHERE id = ?').run(name, timestamp, id).changes
        if (!changed) throw new AppError('INVALID_REQUEST', '标签已不存在。')
      }
      return { id, name }
    })
  }

  setForBook(bookId: string, ids: readonly string[]): string[] {
    if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !id)) {
      throw new AppError('INVALID_REQUEST', '标签列表无效。')
    }
    const selected = [...new Set(ids)].sort()
    if (selected.length > MAX_BOOK_TAGS) throw new AppError('INVALID_REQUEST', `每本书最多添加 ${MAX_BOOK_TAGS} 个标签。`)
    return this.connection.transaction(db => {
      if (!db.prepare('SELECT 1 FROM books WHERE id = ? AND deleted_at IS NULL').get(bookId)) {
        throw new AppError('BOOK_NOT_FOUND', '这本书已不在书架中。')
      }
      const json = JSON.stringify(selected)
      const count = db.prepare('SELECT count(*) AS n FROM tags WHERE id IN (SELECT value FROM json_each(?))').get(json)
      if (count?.n !== selected.length) throw new AppError('INVALID_REQUEST', '所选标签已不存在。')
      db.prepare('DELETE FROM book_tags WHERE book_id = ? AND tag_id NOT IN (SELECT value FROM json_each(?))').run(bookId, json)
      db.prepare(`INSERT INTO book_tags(book_id, tag_id, created_at)
        SELECT ?, value, ? FROM json_each(?) WHERE value NOT IN (SELECT tag_id FROM book_tags WHERE book_id = ?)`)
        .run(bookId, this.now(), json, bookId)
      return selected
    })
  }

  delete(id: string): boolean {
    return this.connection.run(db => db.prepare('DELETE FROM tags WHERE id = ?').run(id).changes === 1)
  }
}
