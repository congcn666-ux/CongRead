import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { AppError } from '../services/errors'

export type DatabaseErrorReason = 'BUSY' | 'CLOSED' | 'CORRUPT' | 'FULL' | 'FAILED'
export class StorageError extends AppError {
  constructor(public readonly reason: DatabaseErrorReason) {
    super(
      'STORAGE_FAILED',
      reason === 'BUSY'
        ? '书库正在使用中，请稍后重试。'
        : reason === 'FULL'
          ? '磁盘空间不足，请清理空间后重试。'
          : '无法访问书库，请检查存储后重试。',
    )
  }
}
export function mapDatabaseError(error: unknown): AppError {
  if (error instanceof AppError) return error
  const code = (error as { errcode?: number; code?: string })?.errcode
  const primary = typeof code === 'number' ? code & 255 : 0
  return new StorageError(
    primary === 5 || primary === 6
      ? 'BUSY'
      : primary === 11 || primary === 26
        ? 'CORRUPT'
        : primary === 13
          ? 'FULL'
          : 'FAILED',
  )
}

export class DatabaseConnection {
  private handle: DatabaseSync | null = null
  constructor(
    readonly filename: string,
    private readonly timeout = 1000,
    private readonly journalMode: 'WAL' | 'DELETE' = 'WAL',
  ) {
    if (!Number.isFinite(timeout)) throw new StorageError('FAILED')
  }
  open(): this {
    if (this.handle) return this
    let database: DatabaseSync | undefined
    try {
      if (this.filename !== ':memory:') mkdirSync(path.dirname(path.resolve(this.filename)), { recursive: true })
      database = new DatabaseSync(this.filename, { allowExtension: false, defensive: true, enableDoubleQuotedStringLiterals: false })
      database.exec(`PRAGMA foreign_keys = ON; PRAGMA trusted_schema = OFF; PRAGMA journal_mode = ${this.journalMode}; PRAGMA synchronous = FULL`)
      database.exec('PRAGMA busy_timeout = ' + Math.max(0, Math.min(60_000, Math.trunc(this.timeout))))
      this.handle = database
      return this
    } catch (error) {
      try { database?.close() } catch { /* Preserve the opening failure. */ }
      throw mapDatabaseError(error)
    }
  }
  get database(): DatabaseSync {
    if (!this.handle) throw new StorageError('CLOSED')
    return this.handle
  }
  run<T>(operation: (database: DatabaseSync) => T): T {
    try { return operation(this.database) } catch (error) { throw mapDatabaseError(error) }
  }
  transaction<T>(operation: (database: DatabaseSync) => T extends PromiseLike<unknown> ? never : T,
    mode: 'deferred' | 'immediate' = 'immediate'): T {
    if (operation.constructor.name === 'AsyncFunction') throw new StorageError('FAILED')
    return this.run((database) => {
      database.exec(mode === 'deferred' ? 'BEGIN' : 'BEGIN IMMEDIATE')
      try {
        const result = operation(database)
        if (result && typeof (result as { then?: unknown }).then === 'function') throw new StorageError('FAILED')
        database.exec('COMMIT')
        return result
      } catch (error) {
        try { database.exec('ROLLBACK') } catch { /* Preserve the original error. */ }
        throw error
      }
    })
  }
  close(): void {
    if (!this.handle) return
    const database = this.handle
    try {
      if (database.isTransaction) database.exec('ROLLBACK')
      database.close()
      this.handle = null
    } catch (error) { throw mapDatabaseError(error) }
  }
}
export function createTestDatabase(): { connection: DatabaseConnection; directory: string; dispose: () => void } {
  const directory = mkdtempSync(path.join(tmpdir(), 'congread-db-'))
  const connection = new DatabaseConnection(path.join(directory, 'test.sqlite')).open()
  return { connection, directory, dispose: () => { connection.close(); rmSync(directory, { recursive: true, force: true }) } }
}
