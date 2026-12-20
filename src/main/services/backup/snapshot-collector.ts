import { primaryBookFile } from './book-files'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { backup as sqliteBackup, DatabaseSync } from 'node:sqlite'
import {
  BACKUP_ARCHIVE_MAGIC,
  BACKUP_CHECKSUMS_PATH,
  BACKUP_DATABASE_PATH,
  BACKUP_FORMAT_VERSION,
  BACKUP_MANIFEST_PATH,
  categoryForBackupPath,
  isSafeBackupEntryPath,
  parseBackupChecksums,
  parseBackupManifest,
  validateBackupManifestChecksums,
  type BackupChecksums,
  type BackupManifest,
  type BackupManifestEntry,
} from '../../../shared/backup'
import { DatabaseConnection } from '../../db/connection'
import { AppError } from '../errors'
import { StreamingZipWriter } from './zip-writer'

export interface BackupStagingProgress {
  readonly completedUnits: number
  readonly totalUnits: number
  readonly phase: 'snapshot' | 'collect' | 'archive' | 'finalize'
}

export interface BackupStagingOptions {
  readonly userDataPath: string
  readonly connection: DatabaseConnection
  readonly appVersion: string
  readonly stagingRoot?: string
  readonly signal?: AbortSignal
  readonly onProgress?: (progress: BackupStagingProgress) => void
  readonly now?: () => string
}

export interface StagedBackupArchive {
  readonly tempDir: string
  readonly archivePath: string
  readonly manifest: BackupManifest
  readonly checksums: BackupChecksums
  readonly archiveBytes: number
  readonly cleanup: () => Promise<void>
}

interface SnapshotSummary {
  readonly schemaVersion: number
  readonly books: readonly { readonly id: string; readonly format: string; readonly deletedAt: string | null }[]
  readonly coverPaths: readonly string[]
  readonly counts: {
    readonly books: number
    readonly deletedBooks: number
    readonly annotations: number
    readonly tags: number
    readonly readingSessions: number
    readonly coverAssets: number
  }
}

interface CollectedSource {
  readonly entryPath: string
  readonly sourcePath: string
  readonly compress: boolean
}

const PRECOMPRESSED_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.zip', '.gz', '.epub', '.pdf'])

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new AppError('CANCELLED', '备份任务已取消。')
}

function compareBinary(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

async function assertRegularDirectory(dirPath: string): Promise<boolean> {
  try {
    const stats = await lstat(dirPath)
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new AppError('STORAGE_FAILED', '受控数据目录异常，无法执行备份。')
    }
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return false
    throw error
  }
}

async function assertRegularFile(filePath: string): Promise<void> {
  const stats = await lstat(filePath)
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new AppError('STORAGE_FAILED', '受控数据文件异常，无法执行备份。')
  }
}

/** Creates a standalone, consistent SQLite snapshot in DELETE journal mode with integrity verification. */
export async function createDatabaseSnapshot(
  connection: DatabaseConnection,
  snapshotPath: string,
  signal?: AbortSignal,
  purpose: 'local' | 'export' = 'local',
): Promise<void> {
  checkAbort(signal)
  await sqliteBackup(connection.database, snapshotPath, {
    rate: 128,
    progress: () => {
      checkAbort(signal)
    },
  })
  checkAbort(signal)
  const snapshotDb = new DatabaseSync(snapshotPath, { allowExtension: false, defensive: true })
  try {
    snapshotDb.exec('PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;')
    if (purpose === 'export') {
      // Rebuild the copy so deleted records and free pages cannot leak source paths.
      snapshotDb.exec(`
        UPDATE books SET original_path = NULL WHERE original_path IS NOT NULL;
        UPDATE import_items SET source_path = NULL WHERE source_path IS NOT NULL;
        VACUUM;
      `)
    }
    const check = snapshotDb.prepare('PRAGMA quick_check').get() as { quick_check?: string } | undefined
    if (check?.quick_check !== 'ok') {
      throw new AppError('STORAGE_FAILED', '数据库快照完整性检查失败。')
    }
  } finally {
    snapshotDb.close()
  }
}

function readSnapshotSummary(snapshotPath: string): SnapshotSummary {
  const db = new DatabaseSync(snapshotPath, { readOnly: true, allowExtension: false, defensive: true })
  try {
    const versionRow = db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v?: number | null } | undefined
    const schemaVersion = typeof versionRow?.v === 'number' && Number.isSafeInteger(versionRow.v) && versionRow.v > 0
      ? versionRow.v
      : 0
    if (schemaVersion < 1) throw new AppError('STORAGE_FAILED', '无法读取有效的数据库版本。')

    const bookRows = db.prepare('SELECT id, format, deleted_at FROM books ORDER BY id').all() as Array<{
      id: string; format: string; deleted_at: string | null
    }>
    const books = bookRows.map(row => ({ id: row.id, format: row.format, deletedAt: row.deleted_at }))
    const deletedBooks = books.filter(book => book.deletedAt !== null).length

    const countOf = (sql: string): number => {
      const row = db.prepare(sql).get() as { n?: number } | undefined
      return typeof row?.n === 'number' ? row.n : 0
    }
    const annotations = countOf('SELECT COUNT(*) AS n FROM annotations')
    const tags = countOf('SELECT COUNT(*) AS n FROM tags')
    const readingSessions = countOf('SELECT COUNT(*) AS n FROM reading_sessions')

    const coverRows = db.prepare(
      `SELECT DISTINCT relative_path FROM assets WHERE kind IN ('cover', 'thumbnail') ORDER BY relative_path`,
    ).all() as Array<{ relative_path: string }>
    const coverPaths: string[] = []
    for (const row of coverRows) {
      if (!row.relative_path.startsWith('covers/') || !isSafeBackupEntryPath(row.relative_path)) {
        throw new AppError('STORAGE_FAILED', '封面资产路径异常，无法备份。')
      }
      coverPaths.push(row.relative_path)
    }

    return {
      schemaVersion,
      books,
      coverPaths,
      counts: {
        books: books.length,
        deletedBooks,
        annotations,
        tags,
        readingSessions,
        coverAssets: coverPaths.length,
      },
    }
  } finally {
    db.close()
  }
}

async function collectBookFiles(
  userDataPath: string,
  books: SnapshotSummary['books'],
  signal?: AbortSignal,
): Promise<CollectedSource[]> {
  const booksRoot = path.join(userDataPath, 'books')
  const rootExists = await assertRegularDirectory(booksRoot)
  const collected: CollectedSource[] = []

  for (const book of books) {
    checkAbort(signal)
    const bookDir = path.join(booksRoot, book.id)
    const dirExists = rootExists && await assertRegularDirectory(bookDir)
    const primary = primaryBookFile(book.format)
    if (!dirExists || !primary) {
      throw new AppError('STORAGE_FAILED', '书库正文目录缺失或格式不受支持，无法生成完整备份。')
    }
    const entries = (await readdir(bookDir, { withFileTypes: true }))
      .sort((a, b) => compareBinary(a.name, b.name))
    let hasContent = false
    for (const dirent of entries) {
      checkAbort(signal)
      if (dirent.name.startsWith('.')) continue
      const entryPath = `books/${book.id}/${dirent.name}`
      if (!isSafeBackupEntryPath(entryPath)) continue
      const fullPath = path.join(bookDir, dirent.name)
      await assertRegularFile(fullPath)
      if (dirent.name === primary) hasContent = true
      const ext = path.extname(dirent.name).toLowerCase()
      collected.push({ entryPath, sourcePath: fullPath, compress: !PRECOMPRESSED_EXTENSIONS.has(ext) })
    }
    if (!hasContent) {
      throw new AppError('STORAGE_FAILED', '书籍正文文件缺失，无法生成完整备份。')
    }
  }
  return collected
}

async function collectCoverFiles(
  userDataPath: string,
  coverPaths: readonly string[],
  signal?: AbortSignal,
): Promise<CollectedSource[]> {
  if (coverPaths.length === 0) return []
  const coversRoot = path.join(userDataPath, 'covers')
  if (!(await assertRegularDirectory(coversRoot))) {
    throw new AppError('STORAGE_FAILED', '封面目录缺失，无法生成完整备份。')
  }
  const collected: CollectedSource[] = []
  for (const relativePath of coverPaths) {
    checkAbort(signal)
    const fullPath = path.join(userDataPath, ...relativePath.split('/'))
    const resolvedRoot = path.resolve(coversRoot) + path.sep
    if (!path.resolve(fullPath).startsWith(resolvedRoot)) {
      throw new AppError('STORAGE_FAILED', '封面文件路径越界，拒绝备份。')
    }
    await assertRegularFile(fullPath)
    const ext = path.extname(relativePath).toLowerCase()
    collected.push({ entryPath: relativePath, sourcePath: fullPath, compress: !PRECOMPRESSED_EXTENSIONS.has(ext) })
  }
  return collected
}

/** Collects a consistent DB snapshot, books, and covers into a temporary .congread-backup archive with streaming SHA-256 digests. */
export async function collectBackupToTempArchive(options: BackupStagingOptions,
  purpose: 'export' | 'local' = 'export'): Promise<StagedBackupArchive> {
  const { userDataPath, connection, appVersion, signal, onProgress } = options
  const now = options.now ?? (() => new Date().toISOString())
  checkAbort(signal)

  const stagingRoot = options.stagingRoot ?? path.join(userDataPath, 'backup-staging')
  await mkdir(stagingRoot, { recursive: true, mode: 0o700 })
  await assertRegularDirectory(stagingRoot)
  const tempDir = path.join(stagingRoot, `${randomUUID()}.tmp`)
  await mkdir(tempDir, { recursive: true, mode: 0o700 })

  const snapshotPath = path.join(tempDir, 'snapshot.sqlite')
  const archivePath = path.join(tempDir, 'archive.congread-backup.tmp')
  let writer: StreamingZipWriter | null = null

  const cleanup = async () => {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
  }

  try {
    onProgress?.({ completedUnits: 0, totalUnits: 3, phase: 'snapshot' })
    await createDatabaseSnapshot(connection, snapshotPath, signal, purpose)
    checkAbort(signal)

    onProgress?.({ completedUnits: 1, totalUnits: 3, phase: 'collect' })
    const summary = readSnapshotSummary(snapshotPath)
    const bookSources = await collectBookFiles(userDataPath, summary.books, signal)
    const coverSources = await collectCoverFiles(userDataPath, summary.coverPaths, signal)
    const allSources: CollectedSource[] = [
      { entryPath: BACKUP_DATABASE_PATH, sourcePath: snapshotPath, compress: true },
      ...bookSources,
      ...coverSources,
    ].sort((a, b) => compareBinary(a.entryPath, b.entryPath))

    const totalUnits = allSources.length + 2
    let completedUnits = 0
    onProgress?.({ completedUnits, totalUnits, phase: 'archive' })

    writer = await StreamingZipWriter.open(archivePath)
    const manifestEntries: BackupManifestEntry[] = []
    const checksumFiles: Record<string, string> = Object.create(null)
    let totalBytes = 0

    for (const source of allSources) {
      checkAbort(signal)
      const digest = await writer.addFile(source.entryPath, source.sourcePath, {
        compress: source.compress,
        signal,
      })
      const category = categoryForBackupPath(source.entryPath)
      if (!category) throw new AppError('STORAGE_FAILED', '备份条目分类无效。')
      manifestEntries.push({
        path: source.entryPath,
        category,
        byteLength: digest.byteLength,
      })
      checksumFiles[source.entryPath] = digest.sha256
      totalBytes += digest.byteLength
      completedUnits += 1
      onProgress?.({ completedUnits, totalUnits, phase: 'archive' })
    }

    checkAbort(signal)
    const manifest = parseBackupManifest({
      format: BACKUP_ARCHIVE_MAGIC,
      formatVersion: BACKUP_FORMAT_VERSION,
      encrypted: false,
      appVersion,
      schemaVersion: summary.schemaVersion,
      createdAt: now(),
      counts: {
        ...summary.counts,
        entries: manifestEntries.length,
        totalBytes,
      },
      entries: manifestEntries,
    })

    const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2), 'utf8')
    const manifestDigest = await writer.addBuffer(BACKUP_MANIFEST_PATH, manifestBytes, { compress: true })
    checksumFiles[BACKUP_MANIFEST_PATH] = manifestDigest.sha256

    const checksums = parseBackupChecksums({
      formatVersion: BACKUP_FORMAT_VERSION,
      algorithm: 'sha256',
      files: checksumFiles,
    })
    const match = validateBackupManifestChecksums(manifest, checksums)
    if (!match.ok) throw new AppError('STORAGE_FAILED', '备份校验失败，请重试。')

    const checksumsBytes = Buffer.from(JSON.stringify(checksums, null, 2), 'utf8')
    await writer.addBuffer(BACKUP_CHECKSUMS_PATH, checksumsBytes, { compress: true })
    completedUnits += 1
    onProgress?.({ completedUnits, totalUnits, phase: 'finalize' })

    checkAbort(signal)
    const { totalArchiveBytes } = await writer.finish()
    writer = null
    // Drop intermediate DB snapshot once the archive is fully flushed to disk.
    await rm(snapshotPath, { force: true }).catch(() => undefined)
    completedUnits += 1
    onProgress?.({ completedUnits, totalUnits, phase: 'finalize' })

    checkAbort(signal)
    return {
      tempDir,
      archivePath,
      manifest,
      checksums,
      archiveBytes: totalArchiveBytes,
      cleanup,
    }
  } catch (error) {
    if (writer) await writer.abort()
    await cleanup()
    throw error
  }
}
