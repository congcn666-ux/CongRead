import { randomUUID } from 'node:crypto'
import { normalizeTagName, type Tag } from '../../shared/domain'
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

  delete(id: string): boolean {
    return this.connection.run(db => db.prepare('DELETE FROM tags WHERE id = ?').run(id).changes === 1)
  }
}
