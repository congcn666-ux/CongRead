import { createHash, randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import {
  chmod,
  link,
  lstat,
  open,
  readFile,
  realpath,
  unlink,
  type FileHandle,
} from 'node:fs/promises'
import path from 'node:path'
import type { Stats } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { LOCATOR_SCHEMA_VERSION } from '../../shared/locator'
import { DEFAULT_THEME_MODE, type ThemeMode } from '../../shared/models'
import { AppError } from '../services/errors'
import { DatabaseConnection } from './connection'
import {
  captureLegacyData,
  type CapturedLegacyData,
  type LegacyDiscovery,
} from './legacy-discovery'
import { migrateDatabase, migrationChecksum, migrationSetHash } from './migrations'
import { DEFAULT_READER_SETTINGS_RECORD, toStoredTheme } from './repositories'
import { DATABASE_MIGRATIONS } from './schema'

const FINAL_DATABASE_NAME = 'congread.sqlite'
const MIGRATION_LOCK_NAME = 'congread-migration.lock'
const RUN_ID_PATTERN = /^[0-9a-f]{32}$/

export type LegacyMigrationStage =
  | 'afterDiscovery'
  | 'afterSnapshot'
  | 'afterTempCreated'
  | 'afterImport'
  | 'afterValidation'
  | 'afterMarker'
  | 'afterClose'
  | 'beforeSwitch'
  | 'afterDatabasePublish'
  | 'beforeMarkerPublish'
  | 'afterCompleteMarkerPublish'

export interface LegacyMigrationStageContext {
  readonly runId: string
  readonly snapshotPath: string
  readonly tempDatabasePath: string
  readonly pendingMarkerPath: string
  readonly finalDatabasePath: string
  readonly completeMarkerPath: string
}

export interface LegacyMigrationOptions {
  readonly now?: () => string
  readonly createRunId?: () => string
  readonly onStage?: (
    stage: LegacyMigrationStage,
    context: LegacyMigrationStageContext,
  ) => void | Promise<void>
  readonly afterImportedBook?: (bookIndex: number) => void
}

export type LegacyMigrationErrorReason =
  | 'ALREADY_MIGRATED'
  | 'MIGRATION_LOCKED'
  | 'ARTIFACT_EXISTS'
  | 'INVALID_RUNTIME'
  | 'SOURCE_CHANGED'
  | 'VALIDATION_FAILED'
  | 'FAILED'

export class LegacyMigrationError extends AppError {
  constructor(public readonly reason: LegacyMigrationErrorReason) {
    super('STORAGE_FAILED', '旧版书库迁移未完成，原数据仍可继续使用。')
    this.name = 'LegacyMigrationError'
  }
}

export interface LegacyMigrationSuccess {
  readonly status: 'migrated'
  readonly runId: string
  readonly databasePath: string
  readonly snapshotPath: string
  readonly markerPath: string
  readonly sourceSnapshotHash: string
  readonly migrationSetHash: string
}

export interface LegacyMigrationNeedsReview {
  readonly status: 'switched_needs_review'
  readonly runId: string
  readonly databasePath: string
  readonly snapshotPath: string
  readonly pendingMarkerPath: string
}

export type LegacyMigrationResult = LegacyMigrationSuccess | LegacyMigrationNeedsReview

interface FileIdentity {
  readonly dev: number
  readonly ino: number
}

interface OwnedFile {
  readonly path: string
  readonly identity: FileIdentity
}

interface SourceManifest {
  readonly version: 1
  readonly libraryFound: boolean
  readonly settingsFound: boolean
  readonly booksDirectoryFound: boolean
  readonly settings: { readonly fontSize: number; readonly themeMode?: ThemeMode }
  readonly books: readonly {
    readonly id: string
    readonly contentRelativePath: string
    readonly contentLength: number
    readonly contentByteLength: number
    readonly contentHash: string
  }[]
  readonly legacyBooksMustBeRetained: true
}

function fail(reason: LegacyMigrationErrorReason): never {
  throw new LegacyMigrationError(reason)
}

function isIsoTimestamp(value: string): boolean {
  const date = new Date(value)
  return Number.isFinite(date.valueOf()) && date.toISOString() === value
}

function identity(stats: Stats): FileIdentity {
  return { dev: stats.dev, ino: stats.ino }
}

function sameIdentity(left: FileIdentity, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino
}

function samePath(left: string, right: string): boolean {
  const normalizedLeft = path.normalize(left)
  const normalizedRight = path.normalize(right)
  return process.platform === 'win32'
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight
}

function sha256(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

async function sha256File(filename: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filename)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

async function exists(filename: string): Promise<boolean> {
  try {
    await lstat(filename)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    return fail('FAILED')
  }
}

async function establishRoot(userDataPath: string): Promise<string> {
  const resolved = path.resolve(userDataPath)
  try {
    const stats = await lstat(resolved)
    const canonical = await realpath(resolved)
    if (!stats.isDirectory() || stats.isSymbolicLink() || !samePath(canonical, resolved)) {
      return fail('FAILED')
    }
    return canonical
  } catch (error) {
    if (error instanceof LegacyMigrationError) throw error
    return fail('FAILED')
  }
}

async function createExclusiveDurableFile(filename: string, bytes: Uint8Array): Promise<OwnedFile> {
  let handle: FileHandle | null = null
  let created: OwnedFile | null = null
  try {
    handle = await open(filename, 'wx', 0o600)
    const opened = await handle.stat()
    created = { path: filename, identity: identity(opened) }
    await handle.writeFile(bytes)
    await handle.sync()
    const stats = await handle.stat()
    if (!stats.isFile() || stats.isSymbolicLink() || stats.size !== bytes.byteLength) return fail('FAILED')
    return { path: filename, identity: identity(stats) }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return fail('ARTIFACT_EXISTS')
    try {
      await handle?.close()
      handle = null
      await removeOwned(created)
    } catch {
      // The caller still receives a stable failure; never touch a different inode.
    }
    if (error instanceof LegacyMigrationError) throw error
    return fail('FAILED')
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

async function syncFile(filename: string): Promise<void> {
  const handle = await open(filename, 'r+')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

async function syncDirectory(directory: string): Promise<void> {
  if (process.platform === 'win32') return
  const handle = await open(directory, 'r')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

async function removeOwned(file: OwnedFile | null): Promise<boolean> {
  if (file === null) return true
  try {
    const stats = await lstat(file.path)
    if (stats.isSymbolicLink() || !sameIdentity(file.identity, stats)) return false
    await unlink(file.path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
    throw error
  }
}

async function isOwnedContent(file: OwnedFile | null, expected: Buffer | null): Promise<boolean> {
  if (file === null || expected === null) return false
  try {
    const stats = await lstat(file.path)
    return !stats.isSymbolicLink() &&
      sameIdentity(file.identity, stats) &&
      (await readFile(file.path)).equals(expected)
  } catch {
    return false
  }
}

async function removeOwnedContent(file: OwnedFile | null, expected: Buffer | null): Promise<boolean> {
  if (!(await isOwnedContent(file, expected)) || file === null) return false
  await unlink(file.path)
  return true
}

function publicManifest(discovery: Readonly<LegacyDiscovery>): SourceManifest {
  return Object.freeze({
    version: 1,
    libraryFound: discovery.libraryFound,
    settingsFound: discovery.settingsFound,
    booksDirectoryFound: discovery.booksDirectoryFound,
    settings: Object.freeze(discovery.settings.themeMode === DEFAULT_THEME_MODE
      ? { fontSize: discovery.settings.fontSize }
      : { ...discovery.settings }),
    books: Object.freeze(discovery.books.map(({ metadata, contentRelativePath, contentByteLength }) => Object.freeze({
      id: metadata.id,
      contentRelativePath: contentRelativePath.replaceAll('\\', '/'),
      contentLength: metadata.contentLength,
      contentByteLength,
      contentHash: metadata.contentHash,
    }))),
    legacyBooksMustBeRetained: true,
  })
}

function sourceDescription(bytes: Buffer | null): Readonly<Record<string, unknown>> {
  return bytes === null
    ? Object.freeze({ present: false, byteLength: 0, sha256: null, base64: null })
    : Object.freeze({
      present: true,
      byteLength: bytes.byteLength,
      sha256: sha256(bytes),
      base64: bytes.toString('base64'),
    })
}

function snapshotBytes(captured: Readonly<CapturedLegacyData>, runId: string, createdAt: string): Buffer {
  return Buffer.from(JSON.stringify({
    snapshotVersion: 1,
    runId,
    createdAt,
    sources: {
      libraryJson: sourceDescription(captured.libraryJson),
      settingsJson: sourceDescription(captured.settingsJson),
    },
    manifest: publicManifest(captured.discovery),
  }), 'utf8')
}

function bookStatus(anchorOffset: number, percentage: number, lastReadAt: string | null): 'unread' | 'reading' | 'finished' {
  if (percentage >= 100) return 'finished'
  return anchorOffset > 0 || lastReadAt !== null ? 'reading' : 'unread'
}

function importLegacyData(
  database: DatabaseSync,
  captured: Readonly<CapturedLegacyData>,
  runId: string,
  sourceSnapshotHash: string,
  sourceManifestHash: string,
  migrationsHash: string,
  completedAt: string,
  afterImportedBook?: (bookIndex: number) => void,
): void {
  const addBook = database.prepare(`INSERT INTO books (
    id, format, title, author, description, imported_title, imported_author, imported_description,
    content_hash, source_encoding, original_file_name, original_path, content_length, cover_asset_id,
    status, imported_at, last_read_at, deleted_at
  ) VALUES (?, 'txt', ?, NULL, NULL, ?, NULL, NULL, ?, ?, ?, ?, ?, NULL, ?, ?, ?, NULL)`)
  const addProgress = database.prepare(`INSERT INTO reading_progress (
    book_id, locator_schema_version, locator_format, locator_json, percentage, updated_at
  ) VALUES (?, ?, 'txt', ?, ?, ?)`)
  for (const [bookIndex, { metadata }] of captured.discovery.books.entries()) {
    addBook.run(
      metadata.id,
      metadata.title,
      metadata.title,
      metadata.contentHash,
      metadata.sourceEncoding,
      metadata.originalFileName,
      metadata.originalPath,
      metadata.contentLength,
      bookStatus(metadata.progress.anchorOffset, metadata.progress.percentage, metadata.lastReadAt),
      metadata.importedAt,
      metadata.lastReadAt,
    )
    addProgress.run(
      metadata.id,
      LOCATOR_SCHEMA_VERSION,
      JSON.stringify({ schemaVersion: LOCATOR_SCHEMA_VERSION, format: 'txt', offset: metadata.progress.anchorOffset }),
      metadata.progress.percentage,
      metadata.progress.updatedAt,
    )
    afterImportedBook?.(bookIndex)
  }
  database.prepare(`INSERT INTO reader_settings (
    id, schema_version, theme, font_family, font_size, line_height, paragraph_spacing,
    content_width, text_align, reading_mode, updated_at
  ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    DEFAULT_READER_SETTINGS_RECORD.schemaVersion,
    toStoredTheme(captured.discovery.settings.themeMode),
    DEFAULT_READER_SETTINGS_RECORD.fontFamily,
    captured.discovery.settings.fontSize,
    DEFAULT_READER_SETTINGS_RECORD.lineHeight,
    DEFAULT_READER_SETTINGS_RECORD.paragraphSpacing,
    DEFAULT_READER_SETTINGS_RECORD.contentWidth,
    DEFAULT_READER_SETTINGS_RECORD.textAlign,
    DEFAULT_READER_SETTINGS_RECORD.readingMode,
    completedAt,
  )
  database.prepare(`INSERT INTO legacy_migration_completion (
    id, run_id, source_snapshot_hash, source_manifest_hash, migration_set_hash, completed_at
  ) VALUES (1, ?, ?, ?, ?, ?)`).run(
    runId,
    sourceSnapshotHash,
    sourceManifestHash,
    migrationsHash,
    completedAt,
  )
}

function jsonEqual(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

function validateImportedData(
  database: DatabaseSync,
  captured: Readonly<CapturedLegacyData>,
  runId: string,
  sourceSnapshotHash: string,
  sourceManifestHash: string,
  migrationsHash: string,
  completedAt: string,
): void {
  const expectedBooks = captured.discovery.books.map(({ metadata }) => ({
    id: metadata.id,
    format: 'txt',
    title: metadata.title,
    author: null,
    description: null,
    importedTitle: metadata.title,
    importedAuthor: null,
    importedDescription: null,
    contentHash: metadata.contentHash,
    sourceEncoding: metadata.sourceEncoding,
    originalFileName: metadata.originalFileName,
    originalPath: metadata.originalPath,
    contentLength: metadata.contentLength,
    coverAssetId: null,
    status: bookStatus(metadata.progress.anchorOffset, metadata.progress.percentage, metadata.lastReadAt),
    importedAt: metadata.importedAt,
    lastReadAt: metadata.lastReadAt,
    deletedAt: null,
  })).sort((left, right) => left.id.localeCompare(right.id))
  const books = database.prepare(`SELECT
    id, format, title, author, description, imported_title AS importedTitle,
    imported_author AS importedAuthor, imported_description AS importedDescription,
    content_hash AS contentHash,
    source_encoding AS sourceEncoding, original_file_name AS originalFileName,
    original_path AS originalPath, content_length AS contentLength,
    cover_asset_id AS coverAssetId, status, imported_at AS importedAt,
    last_read_at AS lastReadAt, deleted_at AS deletedAt
  FROM books ORDER BY id`).all()
  if (!jsonEqual(books, expectedBooks)) return fail('VALIDATION_FAILED')

  const expectedProgress = captured.discovery.books.map(({ metadata }) => ({
    bookId: metadata.id,
    locatorSchemaVersion: LOCATOR_SCHEMA_VERSION,
    locatorFormat: 'txt',
    locatorJson: JSON.stringify({ schemaVersion: LOCATOR_SCHEMA_VERSION, format: 'txt', offset: metadata.progress.anchorOffset }),
    percentage: metadata.progress.percentage,
    updatedAt: metadata.progress.updatedAt,
  })).sort((left, right) => left.bookId.localeCompare(right.bookId))
  const progress = database.prepare(`SELECT
    book_id AS bookId, locator_schema_version AS locatorSchemaVersion,
    locator_format AS locatorFormat, locator_json AS locatorJson,
    percentage, updated_at AS updatedAt
  FROM reading_progress ORDER BY book_id`).all()
  if (!jsonEqual(progress, expectedProgress)) return fail('VALIDATION_FAILED')

  const expectedSettings = {
    schemaVersion: DEFAULT_READER_SETTINGS_RECORD.schemaVersion,
    theme: toStoredTheme(captured.discovery.settings.themeMode),
    fontFamily: DEFAULT_READER_SETTINGS_RECORD.fontFamily,
    fontSize: captured.discovery.settings.fontSize,
    lineHeight: DEFAULT_READER_SETTINGS_RECORD.lineHeight,
    paragraphSpacing: DEFAULT_READER_SETTINGS_RECORD.paragraphSpacing,
    contentWidth: DEFAULT_READER_SETTINGS_RECORD.contentWidth,
    textAlign: DEFAULT_READER_SETTINGS_RECORD.textAlign,
    readingMode: DEFAULT_READER_SETTINGS_RECORD.readingMode,
    updatedAt: completedAt,
  }
  const settings = database.prepare(`SELECT
    schema_version AS schemaVersion, theme, font_family AS fontFamily, font_size AS fontSize,
    line_height AS lineHeight, paragraph_spacing AS paragraphSpacing, content_width AS contentWidth,
    text_align AS textAlign, reading_mode AS readingMode, updated_at AS updatedAt
  FROM reader_settings WHERE id = 1`).get()
  if (!jsonEqual(settings, expectedSettings)) return fail('VALIDATION_FAILED')

  const expectedMigrations = DATABASE_MIGRATIONS.map((migration) => ({
    version: migration.version,
    name: migration.name,
    checksum: migrationChecksum(migration),
  }))
  const migrations = database.prepare('SELECT version, name, checksum FROM schema_migrations ORDER BY version').all()
  if (!jsonEqual(migrations, expectedMigrations)) return fail('VALIDATION_FAILED')

  const completion = database.prepare(`SELECT
    run_id AS runId, source_snapshot_hash AS sourceSnapshotHash,
    source_manifest_hash AS sourceManifestHash, migration_set_hash AS migrationSetHash,
    completed_at AS completedAt
  FROM legacy_migration_completion WHERE id = 1`).get()
  if (!jsonEqual(completion, { runId, sourceSnapshotHash, sourceManifestHash, migrationSetHash: migrationsHash, completedAt })) {
    return fail('VALIDATION_FAILED')
  }
  for (const table of [
    ...(DATABASE_MIGRATIONS.length >= 4 ? ['chapter_hidden_choices', 'chapter_hidden_state'] : []),
    ...(DATABASE_MIGRATIONS.length >= 3 ? ['chapter_analyses'] : []),
    'chapters',
    'annotations',
    'tags',
    'book_tags',
    'reading_sessions',
    'assets',
    'import_jobs',
    'import_items',
  ]) {
    const row = database.prepare('SELECT count(*) AS count FROM ' + table).get() as { count?: unknown } | undefined
    if (row?.count !== 0) return fail('VALIDATION_FAILED')
  }
  if (database.prepare('PRAGMA foreign_key_check').all().length !== 0) return fail('VALIDATION_FAILED')
  const integrity = database.prepare('PRAGMA integrity_check').get() as Record<string, unknown> | undefined
  if (integrity?.integrity_check !== 'ok') return fail('VALIDATION_FAILED')
  const journal = database.prepare('PRAGMA journal_mode').get() as Record<string, unknown> | undefined
  if (journal?.journal_mode !== 'delete') return fail('VALIDATION_FAILED')
}

function sameSource(left: Readonly<CapturedLegacyData>, right: Readonly<CapturedLegacyData>): boolean {
  const sameBytes = (a: Buffer | null, b: Buffer | null) =>
    a === null ? b === null : b !== null && a.equals(b)
  return sameBytes(left.libraryJson, right.libraryJson) &&
    sameBytes(left.settingsJson, right.settingsJson) &&
    jsonEqual(publicManifest(left.discovery), publicManifest(right.discovery))
}

async function assertSourceUnchanged(root: string, captured: Readonly<CapturedLegacyData>): Promise<void> {
  let recaptured: Readonly<CapturedLegacyData>
  try {
    recaptured = await captureLegacyData(root)
  } catch {
    return fail('SOURCE_CHANGED')
  }
  if (!sameSource(captured, recaptured)) return fail('SOURCE_CHANGED')
}

async function ensureNoSqliteSidecars(tempDatabasePath: string): Promise<void> {
  for (const suffix of ['-journal', '-wal', '-shm']) {
    if (await exists(`${tempDatabasePath}${suffix}`)) return fail('VALIDATION_FAILED')
  }
}

function normalizeFailure(error: unknown): LegacyMigrationError {
  return error instanceof LegacyMigrationError ? error : new LegacyMigrationError('FAILED')
}

export async function migrateLegacyStorage(
  userDataPath: string,
  options: LegacyMigrationOptions = {},
): Promise<LegacyMigrationResult> {
  const root = await establishRoot(userDataPath)
  const runId = options.createRunId?.() ?? randomBytes(16).toString('hex')
  const completedAt = options.now?.() ?? new Date().toISOString()
  if (!RUN_ID_PATTERN.test(runId) || !isIsoTimestamp(completedAt)) return fail('INVALID_RUNTIME')

  const context: LegacyMigrationStageContext = Object.freeze({
    runId,
    snapshotPath: path.join(root, `congread-migration-${runId}.snapshot.json`),
    tempDatabasePath: path.join(root, `congread-migration-${runId}.temp.sqlite`),
    pendingMarkerPath: path.join(root, `congread-migration-${runId}.marker.pending.json`),
    finalDatabasePath: path.join(root, FINAL_DATABASE_NAME),
    completeMarkerPath: path.join(root, `congread-migration-${runId}.marker.complete.json`),
  })
  const lockPath = path.join(root, MIGRATION_LOCK_NAME)
  let lock: OwnedFile | null = null
  let snapshot: OwnedFile | null = null
  let tempDatabase: OwnedFile | null = null
  let pendingMarker: OwnedFile | null = null
  let completeMarker: OwnedFile | null = null
  let pendingMarkerBytes: Buffer | null = null
  let connection: DatabaseConnection | null = null
  let published = false

  try {
    try {
      lock = await createExclusiveDurableFile(lockPath, Buffer.from(JSON.stringify({
        lockVersion: 1,
        runId,
        pid: process.pid,
        createdAt: completedAt,
      }), 'utf8'))
    } catch (error) {
      if (error instanceof LegacyMigrationError && error.reason === 'ARTIFACT_EXISTS') return fail('MIGRATION_LOCKED')
      throw error
    }
    if (await exists(context.finalDatabasePath)) return fail('ALREADY_MIGRATED')
    for (const candidate of [
      context.snapshotPath,
      context.tempDatabasePath,
      context.pendingMarkerPath,
      context.completeMarkerPath,
    ]) {
      if (await exists(candidate)) return fail('ARTIFACT_EXISTS')
    }

    const captured = await captureLegacyData(root)
    await options.onStage?.('afterDiscovery', context)
    const manifest = publicManifest(captured.discovery)
    const manifestHash = sha256(JSON.stringify(manifest))
    const serializedSnapshot = snapshotBytes(captured, runId, completedAt)
    const sourceSnapshotHash = sha256(serializedSnapshot)
    snapshot = await createExclusiveDurableFile(context.snapshotPath, serializedSnapshot)
    await chmod(context.snapshotPath, 0o400)
    const snapshotStats = await lstat(context.snapshotPath)
    snapshot = { path: snapshot.path, identity: identity(snapshotStats) }
    const rereadSnapshot = await readFile(context.snapshotPath)
    if (!rereadSnapshot.equals(serializedSnapshot) || sha256(rereadSnapshot) !== sourceSnapshotHash) {
      return fail('VALIDATION_FAILED')
    }
    await syncDirectory(root)
    await options.onStage?.('afterSnapshot', context)

    tempDatabase = await createExclusiveDurableFile(context.tempDatabasePath, Buffer.alloc(0))
    connection = new DatabaseConnection(context.tempDatabasePath, 1000, 'DELETE').open()
    const openedTempStats = await lstat(context.tempDatabasePath)
    if (!sameIdentity(tempDatabase.identity, openedTempStats)) return fail('VALIDATION_FAILED')
    migrateDatabase(connection, DATABASE_MIGRATIONS)
    await options.onStage?.('afterTempCreated', context)
    const migrationsHash = migrationSetHash(DATABASE_MIGRATIONS)
    connection.transaction((database) => importLegacyData(
      database,
      captured,
      runId,
      sourceSnapshotHash,
      manifestHash,
      migrationsHash,
      completedAt,
      options.afterImportedBook,
    ))
    await options.onStage?.('afterImport', context)
    validateImportedData(
      connection.database,
      captured,
      runId,
      sourceSnapshotHash,
      manifestHash,
      migrationsHash,
      completedAt,
    )
    await options.onStage?.('afterValidation', context)

    await assertSourceUnchanged(root, captured)
    const currentSnapshotStats = await lstat(context.snapshotPath)
    if (
      !sameIdentity(snapshot.identity, currentSnapshotStats) ||
      sha256(await readFile(context.snapshotPath)) !== sourceSnapshotHash
    ) return fail('VALIDATION_FAILED')
    const tempStats = await lstat(context.tempDatabasePath)
    if (!sameIdentity(tempDatabase.identity, tempStats) || !tempStats.isFile()) return fail('VALIDATION_FAILED')
    const tempDatabaseHash = await sha256File(context.tempDatabasePath)
    const markerBytes = Buffer.from(JSON.stringify({
      markerVersion: 1,
      status: 'complete',
      runId,
      completedAt,
      sourceSnapshot: {
        fileName: path.basename(context.snapshotPath),
        sha256: sourceSnapshotHash,
        byteLength: serializedSnapshot.byteLength,
        dev: String(snapshot.identity.dev),
        ino: String(snapshot.identity.ino),
      },
      database: {
        fileName: FINAL_DATABASE_NAME,
        preparedFileName: path.basename(context.tempDatabasePath),
        sha256: tempDatabaseHash,
        byteLength: tempStats.size,
        dev: String(tempDatabase.identity.dev),
        ino: String(tempDatabase.identity.ino),
        schemaVersion: DATABASE_MIGRATIONS.length,
        migrationSetHash: migrationsHash,
      },
      sourceManifestHash: manifestHash,
      legacyBooksMustBeRetained: true,
    }), 'utf8')
    pendingMarkerBytes = markerBytes
    pendingMarker = await createExclusiveDurableFile(context.pendingMarkerPath, markerBytes)
    if (!(await readFile(context.pendingMarkerPath)).equals(markerBytes)) return fail('VALIDATION_FAILED')
    await options.onStage?.('afterMarker', context)

    connection.close()
    connection = null
    await options.onStage?.('afterClose', context)
    await syncFile(context.tempDatabasePath)
    const closedStats = await lstat(context.tempDatabasePath)
    if (
      !sameIdentity(tempDatabase.identity, closedStats) ||
      closedStats.size !== tempStats.size ||
      await sha256File(context.tempDatabasePath) !== tempDatabaseHash
    ) return fail('VALIDATION_FAILED')
    await ensureNoSqliteSidecars(context.tempDatabasePath)
    await options.onStage?.('beforeSwitch', context)
    await assertSourceUnchanged(root, captured)
    const switchStats = await lstat(context.tempDatabasePath)
    if (
      !sameIdentity(tempDatabase.identity, switchStats) ||
      switchStats.size !== tempStats.size ||
      await sha256File(context.tempDatabasePath) !== tempDatabaseHash ||
      sha256(await readFile(context.snapshotPath)) !== sourceSnapshotHash
    ) return fail('VALIDATION_FAILED')
    await ensureNoSqliteSidecars(context.tempDatabasePath)
    if (!(await isOwnedContent(pendingMarker, markerBytes))) return fail('VALIDATION_FAILED')
    if (await exists(context.finalDatabasePath)) return fail('ALREADY_MIGRATED')

    // A same-volume hard link is an atomic, no-clobber publication. Unlike POSIX
    // rename(), it cannot replace a target created after our final existence check.
    try {
      await link(context.tempDatabasePath, context.finalDatabasePath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return fail('ALREADY_MIGRATED')
      throw error
    }
    published = true
    await options.onStage?.('afterDatabasePublish', context)
    await syncDirectory(root)
    const finalStats = await lstat(context.finalDatabasePath)
    if (
      !sameIdentity(tempDatabase.identity, finalStats) ||
      await sha256File(context.finalDatabasePath) !== tempDatabaseHash
    ) return {
      status: 'switched_needs_review',
      runId,
      databasePath: context.finalDatabasePath,
      snapshotPath: context.snapshotPath,
      pendingMarkerPath: context.pendingMarkerPath,
    }
    if (!(await removeOwned(tempDatabase))) return {
      status: 'switched_needs_review',
      runId,
      databasePath: context.finalDatabasePath,
      snapshotPath: context.snapshotPath,
      pendingMarkerPath: context.pendingMarkerPath,
    }
    await options.onStage?.('beforeMarkerPublish', context)
    await link(context.pendingMarkerPath, context.completeMarkerPath)
    completeMarker = { path: context.completeMarkerPath, identity: pendingMarker.identity }
    const linkedMarkerStats = await lstat(context.completeMarkerPath)
    if (!sameIdentity(pendingMarker.identity, linkedMarkerStats)) {
      await removeOwnedContent(completeMarker, markerBytes)
      return {
        status: 'switched_needs_review',
        runId,
        databasePath: context.finalDatabasePath,
        snapshotPath: context.snapshotPath,
        pendingMarkerPath: context.pendingMarkerPath,
      }
    }
    await options.onStage?.('afterCompleteMarkerPublish', context)
    await syncDirectory(root)
    const completeMarkerStats = await lstat(context.completeMarkerPath)
    if (
      !sameIdentity(pendingMarker.identity, completeMarkerStats) ||
      !(await readFile(context.completeMarkerPath)).equals(markerBytes)
    ) {
      await removeOwnedContent(completeMarker, markerBytes)
      return {
        status: 'switched_needs_review',
        runId,
        databasePath: context.finalDatabasePath,
        snapshotPath: context.snapshotPath,
        pendingMarkerPath: context.pendingMarkerPath,
      }
    }
    if (!(await removeOwnedContent(pendingMarker, markerBytes))) return {
      status: 'switched_needs_review',
      runId,
      databasePath: context.finalDatabasePath,
      snapshotPath: context.snapshotPath,
      pendingMarkerPath: context.pendingMarkerPath,
    }
    await syncDirectory(root)
    return Object.freeze({
      status: 'migrated',
      runId,
      databasePath: context.finalDatabasePath,
      snapshotPath: context.snapshotPath,
      markerPath: context.completeMarkerPath,
      sourceSnapshotHash,
      migrationSetHash: migrationsHash,
    })
  } catch (error) {
    try { connection?.close() } catch { /* Preserve the migration failure. */ }
    if (published) {
      try { await removeOwnedContent(completeMarker, pendingMarkerBytes) } catch { /* Preserve review evidence. */ }
      return Object.freeze({
        status: 'switched_needs_review',
        runId,
        databasePath: context.finalDatabasePath,
        snapshotPath: context.snapshotPath,
        pendingMarkerPath: context.pendingMarkerPath,
      })
    }
    try {
      await removeOwnedContent(pendingMarker, pendingMarkerBytes)
      await removeOwned(tempDatabase)
    } catch {
      // Cleanup is best effort and remains restricted to this unpredictable run id.
    }
    throw normalizeFailure(error)
  } finally {
    try { await removeOwned(lock) } catch { /* A stale lock is safer than deleting an unowned file. */ }
  }
}
