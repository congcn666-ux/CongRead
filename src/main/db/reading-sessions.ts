import type { ReadingCheckpoint } from '../services/reading-stats/session'
import type { ReadingSummaryRequest } from '../../shared/ipc'
import { aggregateReading } from '../services/reading-stats/aggregate'
import { StorageError, type DatabaseConnection } from './connection'

export class SqliteReadingSessions {
  constructor(private readonly connection: DatabaseConnection) {}

  clear(): void {
    this.connection.run(db => db.exec('DELETE FROM reading_sessions'))
  }

  summary(now: number, range: ReadingSummaryRequest['range'] = 'all') {
    return this.connection.run(db => {
      const result = db.prepare(`SELECT s.book_id, b.title, coalesce(p.percentage, 0) AS percentage,
        s.started_at, s.ended_at, s.active_seconds, s.estimated_characters
        FROM reading_sessions s JOIN books b ON b.id = s.book_id
        LEFT JOIN reading_progress p ON p.book_id = s.book_id
        WHERE s.ended_at IS NOT NULL AND s.active_seconds > 0`)
      function* rows() {
        for (const row of result.iterate()) {
          yield {
            bookId: String(row.book_id), title: String(row.title), percentage: Number(row.percentage),
            start: Date.parse(String(row.started_at)), end: Date.parse(String(row.ended_at)),
            seconds: Number(row.active_seconds), characters: Number(row.estimated_characters),
          }
        }
      }
      return aggregateReading(rows(), now, range)
    })
  }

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
