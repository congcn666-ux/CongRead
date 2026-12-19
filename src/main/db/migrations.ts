import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { DatabaseConnection, StorageError } from './connection'
export interface SchemaMigration {
  version: number; name: string; sql: string
  /** Fixed reviewed identity; changing this implementation requires a new identity/checksum. */
  data?: { readonly id: string; readonly run: (database: DatabaseSync) => void }
}
export function migrationChecksum(migration: SchemaMigration): string {
  const fields: unknown[] = [migration.version, migration.name, migration.sql]
  if (migration.data !== undefined) fields.push(migration.data.id)
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex')
}
/** Immutable fingerprint of an ordered migration prefix, also used by legacy provenance. */
export function migrationSetHash(migrations: readonly SchemaMigration[]): string {
  return createHash('sha256').update(JSON.stringify(migrations.map((migration) => ({
    version: migration.version,
    name: migration.name,
    checksum: migrationChecksum(migration),
  })))).digest('hex')
}
export function migrateDatabase(connection: DatabaseConnection, migrations: readonly SchemaMigration[],
  beforeCommit?: (database: DatabaseSync) => void): void {
  if (migrations.some((migration, index) => migration.version !== index + 1 || !migration.name || !migration.sql.trim() ||
    (migration.data !== undefined && (!migration.data || typeof migration.data.id !== 'string' ||
      !/^[a-z0-9][a-z0-9._-]{0,127}$/.test(migration.data.id) || typeof migration.data.run !== 'function' ||
      migration.data.run.constructor.name === 'AsyncFunction')))) throw new StorageError('CORRUPT')
  connection.transaction((database) => {
    database.exec('CREATE TABLE IF NOT EXISTS schema_migrations(version INTEGER PRIMARY KEY CHECK(version > 0), name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at TEXT NOT NULL) STRICT')
    const applied = database.prepare('SELECT version, name, checksum FROM schema_migrations ORDER BY version').all()
    for (let index = 0; index < applied.length; index++) {
      const row = applied[index]
      const expected = migrations[index]
      if (!expected || row.version !== expected.version || row.name !== expected.name || row.checksum !== migrationChecksum(expected)) throw new StorageError('CORRUPT')
    }
    for (const migration of migrations.slice(applied.length)) {
      database.exec(migration.sql)
      if (migration.data && migration.data.run(database) !== undefined) throw new StorageError('CORRUPT')
      database.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?, ?)').run(migration.version, migration.name, migrationChecksum(migration), new Date().toISOString())
    }
    beforeCommit?.(database)
  })
}
