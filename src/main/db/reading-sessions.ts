import type { ReadingCheckpoint } from '../services/reading-stats/session'
import { StorageError, type DatabaseConnection } from './connection'

export class SqliteReadingSessions {
  constructor(private readonly connection: DatabaseConnection) {}

  save({ id, bookId, start, end, characters, lastActivity }: ReadingCheckpoint): boolean {
    const from = new Date(start).toISOString()
    const until = new Date(end).toISOString()
    try {
      return this.connection.run(db => db.prepare(`INSERT INTO reading_sessions
        (id, book_id, started_at, last_activity_at, ended_at, active_seconds, estimated_characters)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET last_activity_at = excluded.last_activity_at,
          ended_at = excluded.ended_at, active_seconds = excluded.active_seconds,
          estimated_characters = excluded.estimated_characters
        WHERE reading_sessions.book_id = excluded.book_id AND reading_sessions.started_at = excluded.started_at
          AND reading_sessions.ended_at <= excluded.ended_at`)
        .run(id, bookId, from, new Date(lastActivity).toISOString(), until, Math.floor((end - start) / 1000), characters).changes === 1)
    } catch (error) {
      if (error instanceof StorageError) return false
      throw error
    }
  }
}
