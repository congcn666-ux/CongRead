import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { MAX_BOOK_TAGS, normalizeTagName, type Tag } from '../../shared/domain'
import type { PageRequest, PageResponse } from '../../shared/ipc'
import { MAX_PAGE_SIZE } from '../../shared/validation'
import { AppError } from '../services/errors'
import { type DatabaseConnection, StorageError } from './connection'

export class TagConflict extends AppError {
  constructor() { super('INVALID_REQUEST', '同名标签已存在。') }
}

function decodeTag({ id, name }: Record<string, unknown>): Tag {
  if (typeof id !== 'string' || typeof name !== 'string') throw new StorageError('CORRUPT')
  return { id, name }
}

export class SqliteTagsRepository {
  constructor(private readonly connection: DatabaseConnection, private readonly now: () => string) {}

  searchTags(bookId: string): Tag[] {
    return this.connection.run(db => db.prepare(`SELECT t.id, t.name FROM tags t
      JOIN book_tags bt ON bt.tag_id = t.id WHERE bt.book_id = ? ORDER BY t.id`).all(bookId).map(decodeTag))
  }

  affectedBooks(id: string, nextName: string | null): string[] {
    return this.connection.run(db => db.prepare(`SELECT b.id FROM books b JOIN book_tags bt ON b.id = bt.book_id
      JOIN tags t ON t.id = bt.tag_id WHERE t.id = ? AND b.deleted_at IS NULL AND t.name IS NOT ? COLLATE BINARY`)
      .all(id, nextName).map(row => String(row.id)))
  }

  list(): Tag[] {
    return this.connection.run(db => db.prepare('SELECT id, name FROM tags ORDER BY name COLLATE NOCASE').all()
      .map(decodeTag))
  }

  page({ cursor, pageSize }: PageRequest): PageResponse<Tag> {
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) {
      throw new AppError('INVALID_REQUEST', '标签分页大小无效。')
    }
    return this.connection.run(db => {
      const rows = db.prepare('SELECT id, name FROM tags WHERE id > ? ORDER BY id LIMIT ?').all(cursor ?? '', pageSize + 1)
      const items = rows.slice(0, pageSize).map(decodeTag)
      return { items, nextCursor: rows.length > pageSize ? items.at(-1)!.id : null }
    })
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
    return this.connection.transaction(db => this.setForBookInTransaction(db, bookId, ids).ids)
  }

  setForBookInTransaction(db: DatabaseSync, bookId: string, ids: readonly string[]) {
    if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !id)) {
      throw new AppError('INVALID_REQUEST', '标签列表无效。')
    }
    const selected = [...new Set(ids)].sort()
    if (selected.length > MAX_BOOK_TAGS) throw new AppError('INVALID_REQUEST', `每本书最多添加 ${MAX_BOOK_TAGS} 个标签。`)
    if (!db.prepare('SELECT 1 FROM books WHERE id = ? AND deleted_at IS NULL').get(bookId)) {
      throw new AppError('BOOK_NOT_FOUND', '这本书已不在书架中。')
    }
    const json = JSON.stringify(selected)
    const count = db.prepare('SELECT count(*) AS n FROM tags WHERE id IN (SELECT value FROM json_each(?))').get(json)
    if (count?.n !== selected.length) throw new AppError('INVALID_REQUEST', '所选标签已不存在。')
    const removed = db.prepare('DELETE FROM book_tags WHERE book_id = ? AND tag_id NOT IN (SELECT value FROM json_each(?))').run(bookId, json)
    const added = db.prepare(`INSERT INTO book_tags(book_id, tag_id, created_at)
      SELECT ?, value, ? FROM json_each(?) WHERE value NOT IN (SELECT tag_id FROM book_tags WHERE book_id = ?)`)
      .run(bookId, this.now(), json, bookId)
    return { ids: selected, changed: !!(removed.changes || added.changes) }
  }

  delete(id: string): boolean {
    return this.connection.run(db => db.prepare('DELETE FROM tags WHERE id = ?').run(id).changes === 1)
  }
}
