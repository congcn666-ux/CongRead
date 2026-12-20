import { primaryBookFile } from './book-files'
import type { DatabaseSync } from 'node:sqlite'
import { DatabaseConnection } from '../../db/connection'
import { migrateDatabase } from '../../db/migrations'
import { DATABASE_MIGRATIONS } from '../../db/schema'
import { verifyBackupArchive } from './verify-archive'
import { fileDigest } from './restore-files'

type VerifiedArchive = Awaited<ReturnType<typeof verifyBackupArchive>>

function schema(db: DatabaseSync) {
  return db.prepare(`SELECT type, name, tbl_name, sql FROM sqlite_schema
    WHERE name NOT GLOB 'sqlite_*' ORDER BY type, name`).all()
}

function checkDatabase(connection: DatabaseConnection, version: number) {
  const db = connection.database
  // Compare against a clean migration prefix before running any writes against imported tables.
  const reference = new DatabaseConnection(':memory:', 1000, 'DELETE').open()
  try {
    migrateDatabase(reference, DATABASE_MIGRATIONS.slice(0, version))
    if (JSON.stringify(schema(db)) !== JSON.stringify(schema(reference.database))) {
      throw new Error('备份数据库结构与版本不符。')
    }
  } finally { reference.close() }
  const applied = db.prepare('SELECT count(*) AS n FROM schema_migrations').get()
  if (applied?.n !== version || db.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok' ||
      db.prepare('PRAGMA foreign_key_check').get()) {
    throw new Error('备份数据库完整性检查失败。')
  }
}

function checkResources(db: DatabaseSync, archive: VerifiedArchive) {
  const counts = archive.manifest.counts
  const facts = db.prepare(`SELECT count(*) AS books, count(deleted_at) AS deletedBooks,
    (SELECT count(*) FROM annotations) AS annotations, (SELECT count(*) FROM tags) AS tags,
    (SELECT count(*) FROM reading_sessions) AS readingSessions,
    (SELECT count(DISTINCT relative_path) FROM assets WHERE kind IN ('cover','thumbnail')) AS coverAssets
    FROM books`).get()!
  for (const key of ['books', 'deletedBooks', 'annotations', 'tags', 'readingSessions', 'coverAssets'] as const) {
    if (facts[key] !== counts[key]) throw new Error('备份统计与数据库不一致。')
  }
  const files = archive.checksums.files
  const books = new Set<string>()
  for (const row of db.prepare('SELECT id, format, content_hash FROM books').iterate()) {
    const id = String(row.id)
    const primary = primaryBookFile(row.format)
    if (!primary || id.includes('/') || files['books/' + id + '/' + primary] !== row.content_hash) {
      throw new Error('书籍格式不受支持或正文摘要与数据库不一致。')
    }
    books.add(id)
  }
  const covers = new Set<string>()
  const sizes = new Map(archive.manifest.entries.map(item => [item.path, item.byteLength]))
  for (const row of db.prepare('SELECT relative_path, byte_length, content_hash FROM assets').iterate()) {
    const name = String(row.relative_path)
    if (!name.startsWith('covers/') || sizes.get(name) !== row.byte_length ||
        (row.content_hash !== null && files[name] !== row.content_hash)) throw new Error('备份资源与数据库不一致。')
    covers.add(name)
  }
  for (const entry of archive.manifest.entries) {
    if ((entry.category === 'book' && !books.has(entry.path.split('/')[1]!)) ||
        (entry.category === 'cover' && !covers.has(entry.path))) throw new Error('备份包含未关联的资源。')
  }
}

/** Accept only archive input. The live profile is never opened or passed into migrations. */
export async function prepareRestoreCandidate(source: string, signal?: AbortSignal, parent?: string) {
  const archive = await verifyBackupArchive(source, signal, parent)
  try {
    const version = archive.manifest.schemaVersion
    if (version > DATABASE_MIGRATIONS.length) throw new Error('备份数据库版本过新，请升级应用。')
    const candidate = new DatabaseConnection(archive.databasePath, 1000, 'DELETE').open()
    try {
      checkDatabase(candidate, version)
      signal?.throwIfAborted()
      migrateDatabase(candidate, DATABASE_MIGRATIONS)
      if (version !== DATABASE_MIGRATIONS.length) checkDatabase(candidate, DATABASE_MIGRATIONS.length)
      checkResources(candidate.database, archive)
      signal?.throwIfAborted()
    } finally { candidate.close() }
    // The archive checksum describes the pre-migration file only.
    return { root: archive.root, databasePath: archive.databasePath, cleanup: archive.cleanup,
      sourceManifest: archive.manifest, schemaVersion: DATABASE_MIGRATIONS.length,
      checksums: archive.checksums.files, databaseDigest: await fileDigest(archive.databasePath) }
  } catch (error) {
    await archive.cleanup()
    throw error
  }
}
