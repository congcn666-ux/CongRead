import { createHash } from 'node:crypto'
import { DatabaseConnection, StorageError } from './connection'
export interface SchemaMigration { version: number; name: string; sql: string }
export function migrationChecksum(migration: SchemaMigration): string {
  return createHash('sha256').update(JSON.stringify([migration.version, migration.name, migration.sql])).digest('hex')
}
/** Immutable fingerprint of an ordered migration prefix, also used by legacy provenance. */
export function migrationSetHash(migrations: readonly SchemaMigration[]): string {
  return createHash('sha256').update(JSON.stringify(migrations.map((migration) => ({
    version: migration.version,
    name: migration.name,
    checksum: migrationChecksum(migration),
  })))).digest('hex')
}
export function migrateDatabase(connection: DatabaseConnection, migrations: readonly SchemaMigration[]): void {
  if (migrations.some((migration, index) => migration.version !== index + 1 || !migration.name || !migration.sql.trim())) throw new StorageError('CORRUPT')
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
      database.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?, ?)').run(migration.version, migration.name, migrationChecksum(migration), new Date().toISOString())
    }
  })
}
