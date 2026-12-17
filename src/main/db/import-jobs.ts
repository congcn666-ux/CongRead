import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { Book, Result } from '../../shared/models'
import type { ImportCandidate } from '../services/import/scan'
import { importFormat } from '../services/import/source'
import type { DatabaseConnection } from './connection'

export class SqliteImportJobs {
  constructor(private readonly connection: DatabaseConnection, private readonly now: () => string) {}

  create(candidates: readonly ImportCandidate[]) {
    const id = randomUUID(), now = this.now()
    return this.connection.transaction(db => {
      db.prepare(`INSERT INTO import_jobs(id,state,total_items,created_at,finished_at) VALUES(?,?,?,?,?)`)
        .run(id, candidates.length ? 'queued' : 'completed', candidates.length, now, candidates.length ? null : now)
      const insert = db.prepare(`INSERT INTO import_items(id,job_id,item_index,source_name,format,state,created_at,updated_at)
        VALUES(?,?,?,?,?,'queued',?,?)`)
      const items = candidates.map(({ filePath }, index) => {
        const itemId = randomUUID()
        insert.run(itemId, id, index, path.basename(filePath) || path.parse(filePath).root || '未命名',
          importFormat(filePath) ?? null, now, now)
        return itemId
      })
      return { id, items }
    })
  }

  start(jobId: string, itemId: string) {
    const now = this.now()
    return this.connection.transaction(db => {
      const started = db.prepare(`UPDATE import_items SET state='running',updated_at=?
        WHERE job_id=? AND id=? AND state='queued'`).run(now, jobId, itemId).changes
      if (started) db.prepare(`UPDATE import_jobs SET state='running',started_at=? WHERE id=? AND state='queued'`).run(now, jobId)
      return !!started
    })
  }

  finish(jobId: string, itemId: string, result: Result<Book>) {
    const now = this.now()
    const error = result.ok ? null : result.error.code
    const state = result.ok ? 'success' : error === 'DUPLICATE_BOOK' ? 'duplicate' : error === 'CANCELLED' ? 'cancelled' : 'failed'
    return this.connection.transaction(db => {
      const updated = db.prepare(`UPDATE import_items SET state=?,book_id=?,content_hash=?,error_code=?,updated_at=?
        WHERE job_id=? AND id=? AND state='running'`).run(state, result.ok ? result.value.id : null,
        result.ok ? result.value.contentHash : null, error, now, jobId, itemId).changes
      if (!updated) return false
      db.prepare(`UPDATE import_jobs SET completed_items=completed_items+1,
        finished_at=CASE WHEN completed_items+1=total_items THEN ? END,
        state=CASE WHEN completed_items+1<total_items THEN 'running'
          WHEN EXISTS(SELECT 1 FROM import_items WHERE job_id=? AND state='cancelled') THEN 'cancelled'
          ELSE 'completed' END WHERE id=?`).run(now, jobId, jobId)
      return true
    })
  }

  /** Only after normal import recovery has reconciled SQLite with published directories. */
  recover() {
    const now = this.now()
    this.connection.transaction(db => {
      db.prepare(`UPDATE import_items SET state='success', book_id=id,
        content_hash=(SELECT content_hash FROM books WHERE books.id=import_items.id),updated_at=?
        WHERE state='running' AND EXISTS(SELECT 1 FROM books WHERE books.id=import_items.id)`).run(now)
      db.prepare(`UPDATE import_items SET state='cancelled',error_code='CANCELLED',updated_at=?
        WHERE state IN ('running','queued')`).run(now)
      db.prepare(`UPDATE import_jobs SET completed_items=total_items,finished_at=?,
        state=CASE WHEN EXISTS(SELECT 1 FROM import_items WHERE job_id=import_jobs.id AND state='cancelled')
          THEN 'cancelled' ELSE 'completed' END WHERE state IN ('queued','running')`).run(now)
    })
  }
}
