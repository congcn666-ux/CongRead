import { DatabaseSync } from 'node:sqlite'
import { mapDatabaseError, StorageError } from '../../db/connection'

/** Published caches are immutable snapshots: no mkdir, initialization, journal-mode changes or repair. */
export class ReadOnlySearchConnection {
  private database: DatabaseSync | null = null
  constructor(filename: string) {
    let opened: DatabaseSync | undefined
    try {
      opened = new DatabaseSync(filename, { readOnly: true, allowExtension: false, defensive: true,
        enableDoubleQuotedStringLiterals: false })
      opened.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA busy_timeout=1000')
      this.database = opened
    } catch (error) { try { opened?.close() } catch { /* Preserve the safe failure. */ } throw mapDatabaseError(error) }
  }
  run<T>(operation: (database: DatabaseSync) => T): T {
    if (!this.database) throw new StorageError('CLOSED')
    try { return operation(this.database) } catch (error) { throw mapDatabaseError(error) }
  }
  transaction<T>(_operation: (database: DatabaseSync) => T extends PromiseLike<unknown> ? never : T): T {
    throw new StorageError('FAILED')
  }
  close(): void {
    if (!this.database) return
    try { this.database.close(); this.database = null } catch (error) { throw mapDatabaseError(error) }
  }
}
