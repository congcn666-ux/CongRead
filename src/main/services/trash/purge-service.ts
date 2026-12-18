import { randomUUID } from 'node:crypto'
import { lstat, mkdir, open, opendir, readdir, readFile, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import type { SqliteBookRepository } from '../../db/repositories'
import { AppError } from '../errors'
import { inspectImportPath, normalizeImportPath } from '../import/source'
import { IMPORT_DIRECTORY_ID } from '../import/workspace'
import { cachePublications, publishedCacheAccess } from '../search/cache-access'

export const PURGE_TRASH_DIRECTORY = 'trash-purge'
export const PURGE_MANIFEST_FILE = 'manifest.json'
const MAX_MANIFEST_BYTES = 64 * 1024
const MAX_RECOVERY_ENTRIES = 10_000
const UUID_V4 = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}'
const COVER_FILE_PATTERN = new RegExp(`^covers/${UUID_V4}(?:\\.(?:png|jpg)|-thumb\\.png)$`)
const STAGING_DIR_PATTERN = new RegExp(`^(${UUID_V4})\\.${UUID_V4}\\.purging$`)
const RETAINED_CACHE_PATTERN = new RegExp(`^(${UUID_V4})\\.${UUID_V4}\\.retained$`)
const PURGE_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

export interface PurgeManifest {
  readonly schemaVersion: 1
  readonly bookId: string
  readonly deletedAt: string
  readonly coverFiles: readonly string[]
}

export interface PurgeStageHooks {
  readonly afterMoveBook?: (stagingDirectory: string) => Promise<void> | void
  readonly afterStage?: (stagingDirectory: string) => Promise<void> | void
  readonly afterCommit?: (stagingDirectory: string) => Promise<void> | void
  readonly beforeCleanup?: (stagingDirectory: string) => Promise<void> | void
}

export interface PurgeBookResult {
  readonly bookId: string
  readonly deletedAt: string
  readonly stagingDirectory: string
  readonly cleaned: boolean
}

export interface PurgeRecoveryReport {
  readonly restored: number
  readonly cleaned: number
  readonly skipped: number
}

type PurgeBookRepository = Pick<SqliteBookRepository, 'exists' | 'getTrashPurgeTarget' | 'purgeTrashed'>

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
}

function isValidTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !PURGE_TIMESTAMP_PATTERN.test(value)) return false
  const time = Date.parse(value)
  return Number.isFinite(time) && new Date(time).toISOString() === value
}

export function isControlledCoverPath(value: unknown): value is string {
  return typeof value === 'string' && COVER_FILE_PATTERN.test(value)
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await lstat(target)
    return true
  } catch (error) {
    if (isMissing(error)) return false
    throw error
  }
}

async function moveIfPresent(source: string, destination: string, kind: 'file' | 'directory'): Promise<boolean> {
  try {
    await inspectImportPath(source, kind)
  } catch (error) {
    if (isMissing(error)) return false
    throw new AppError('STORAGE_FAILED', '无法访问待删除的内部书籍文件。', { cause: error })
  }
  await rename(source, destination)
  return true
}

async function restoreItemIfPresent(source: string, destination: string, kind: 'file' | 'directory'): Promise<boolean> {
  try {
    await inspectImportPath(source, kind)
  } catch (error) {
    if (isMissing(error)) return true
    return false
  }
  const parent = path.dirname(destination)
  await mkdir(parent, { recursive: true })
  await inspectImportPath(parent, 'directory')
  if (await pathExists(destination)) return false
  await rename(source, destination)
  return true
}

async function readManifest(stagingDirectory: string, expectedBookId: string): Promise<PurgeManifest | 'empty' | null> {
  const manifestPath = path.join(stagingDirectory, PURGE_MANIFEST_FILE)
  try {
    const { stats } = await inspectImportPath(manifestPath, 'file')
    if (stats.size > MAX_MANIFEST_BYTES) return null
    const raw = JSON.parse(await readFile(manifestPath, 'utf8')) as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const record = raw as Record<string, unknown>
    if (record.schemaVersion !== 1 || record.bookId !== expectedBookId || !isValidTimestamp(record.deletedAt) ||
      !Array.isArray(record.coverFiles) || !record.coverFiles.every(isControlledCoverPath)) {
      return null
    }
    return {
      schemaVersion: 1,
      bookId: expectedBookId,
      deletedAt: record.deletedAt,
      coverFiles: [...record.coverFiles],
    }
  } catch (error) {
    if (!isMissing(error)) return null
    const entries = await readdir(stagingDirectory)
    return entries.length === 0 ? 'empty' : null
  }
}

export class TrashPurgeService {
  private readonly userData: string
  readonly trashRoot: string
  private readonly booksRoot: string
  private readonly coversRoot: string
  private readonly searchCacheRoot: string

  constructor(userDataPath: string, private readonly books: PurgeBookRepository) {
    this.userData = normalizeImportPath(userDataPath)
    this.trashRoot = path.join(this.userData, PURGE_TRASH_DIRECTORY)
    this.booksRoot = path.join(this.userData, 'books')
    this.coversRoot = path.join(this.userData, 'covers')
    this.searchCacheRoot = path.join(this.userData, 'search-cache')
  }

  private async restoreStaged(stagingDirectory: string, bookId: string, coverFiles: readonly string[]): Promise<boolean> {
    let complete = true
    try {
      const ok = await restoreItemIfPresent(path.join(stagingDirectory, 'book'), path.join(this.booksRoot, bookId), 'directory')
      if (!ok) complete = false
    } catch {
      complete = false
    }

    for (const relativePath of coverFiles) {
      const name = path.basename(relativePath)
      try {
        const ok = await restoreItemIfPresent(path.join(stagingDirectory, 'covers', name), path.join(this.coversRoot, name), 'file')
        if (!ok) complete = false
      } catch {
        complete = false
      }
    }

    const searchCachePath = path.join(this.searchCacheRoot, `${bookId}.sqlite`)
    try {
      const ok = await cachePublications.write(searchCachePath, undefined, () =>
        publishedCacheAccess.write(searchCachePath, undefined, () =>
          restoreItemIfPresent(path.join(stagingDirectory, 'search-cache.sqlite'), searchCachePath, 'file'),
        ),
      )
      if (!ok) complete = false
    } catch {
      complete = false
    }

    if (complete) {
      await rm(stagingDirectory, { recursive: true, force: true }).catch(() => undefined)
    }
    return complete
  }

  private async cleanupSearchCacheResidues(bookId: string): Promise<void> {
    try {
      await inspectImportPath(this.searchCacheRoot, 'directory')
    } catch (error) {
      if (isMissing(error)) return
      throw error
    }
    const base = `${bookId}.sqlite`
    for (const suffix of ['-journal', '-wal', '-shm']) {
      const sidecar = path.join(this.searchCacheRoot, base + suffix)
      try {
        await inspectImportPath(sidecar, 'file')
        await rm(sidecar, { force: true })
      } catch (error) {
        if (!isMissing(error)) throw error
      }
    }
    const entries = await readdir(this.searchCacheRoot)
    for (const entry of entries) {
      const matched = RETAINED_CACHE_PATTERN.exec(entry)
      if (!matched || matched[1] !== bookId) continue
      const retainedPath = path.join(this.searchCacheRoot, entry)
      await inspectImportPath(retainedPath, 'directory')
      await rm(retainedPath, { recursive: true, force: true })
    }
  }

  private async cleanupStaged(stagingDirectory: string, bookId: string, hooks?: PurgeStageHooks): Promise<void> {
    await hooks?.beforeCleanup?.(stagingDirectory)
    const name = path.basename(stagingDirectory)
    if (path.dirname(stagingDirectory) !== this.trashRoot || !STAGING_DIR_PATTERN.test(name)) {
      throw new AppError('STORAGE_FAILED', '临时垃圾目录路径无效。')
    }
    await inspectImportPath(this.trashRoot, 'directory')
    await inspectImportPath(stagingDirectory, 'directory')
    await this.cleanupSearchCacheResidues(bookId)
    await rm(stagingDirectory, { recursive: true, force: true })
  }

  async purgeBook(bookId: string, expectedDeletedAt: string, hooks?: PurgeStageHooks): Promise<PurgeBookResult> {
    if (typeof bookId !== 'string' || !IMPORT_DIRECTORY_ID.test(bookId) || !isValidTimestamp(expectedDeletedAt)) {
      throw new AppError('INVALID_REQUEST', '彻底删除参数无效。')
    }
    const target = this.books.getTrashPurgeTarget(bookId, expectedDeletedAt)
    const coverFiles = target.coverFiles.filter(isControlledCoverPath)
    if (coverFiles.length !== target.coverFiles.length) {
      throw new AppError('STORAGE_FAILED', '封面资产路径异常，已中止彻底删除。')
    }

    await inspectImportPath(this.userData, 'directory')
    await mkdir(this.trashRoot, { recursive: true, mode: 0o700 })
    await inspectImportPath(this.trashRoot, 'directory')

    const stagingDirectory = path.join(this.trashRoot, `${bookId}.${randomUUID()}.purging`)
    let staged = false
    let committed = false
    try {
      await mkdir(stagingDirectory, { mode: 0o700 })
      staged = true
      const manifest: PurgeManifest = { schemaVersion: 1, bookId, deletedAt: target.deletedAt, coverFiles }
      const manifestPath = path.join(stagingDirectory, PURGE_MANIFEST_FILE)
      const handle = await open(manifestPath, 'wx', 0o600)
      try {
        await handle.writeFile(JSON.stringify(manifest), 'utf8')
        await handle.sync()
      } finally {
        await handle.close()
      }

      await moveIfPresent(path.join(this.booksRoot, bookId), path.join(stagingDirectory, 'book'), 'directory')
      await hooks?.afterMoveBook?.(stagingDirectory)

      if (coverFiles.length > 0) {
        const stagedCovers = path.join(stagingDirectory, 'covers')
        await mkdir(stagedCovers, { mode: 0o700 })
        for (const relativePath of coverFiles) {
          const name = path.basename(relativePath)
          await moveIfPresent(path.join(this.coversRoot, name), path.join(stagedCovers, name), 'file')
        }
      }

      const searchCachePath = path.join(this.searchCacheRoot, `${bookId}.sqlite`)
      await cachePublications.write(searchCachePath, undefined, () =>
        publishedCacheAccess.write(searchCachePath, undefined, async () => {
          await moveIfPresent(searchCachePath, path.join(stagingDirectory, 'search-cache.sqlite'), 'file')
        }),
      )

      await hooks?.afterStage?.(stagingDirectory)
      const purged = this.books.purgeTrashed(bookId, target.deletedAt)
      committed = true
      await hooks?.afterCommit?.(stagingDirectory)

      let cleaned = false
      try {
        await this.cleanupStaged(stagingDirectory, purged.bookId, hooks)
        cleaned = true
      } catch {
        // The database transaction already committed; startup recovery will idempotently sweep stagingDirectory.
      }
      return { bookId: purged.bookId, deletedAt: purged.deletedAt, stagingDirectory, cleaned }
    } catch (error) {
      if (staged && !committed) {
        await this.restoreStaged(stagingDirectory, bookId, coverFiles)
      }
      throw error
    }
  }

  /** Runs at startup before opening IPC/windows. Restores uncommitted purges and sweeps committed residues. */
  async recover(): Promise<PurgeRecoveryReport> {
    try {
      await inspectImportPath(this.trashRoot, 'directory')
    } catch (error) {
      if (isMissing(error)) return Object.freeze({ restored: 0, cleaned: 0, skipped: 0 })
      throw new AppError('STORAGE_FAILED', '无法访问回收站临时清理目录。', { cause: error })
    }

    let restored = 0
    let cleaned = 0
    let skipped = 0
    let visited = 0
    const directory = await opendir(this.trashRoot)
    for await (const entry of directory) {
      if (++visited > MAX_RECOVERY_ENTRIES) {
        throw new AppError('STORAGE_FAILED', '回收站临时清理目录条目过多。')
      }
      const matched = STAGING_DIR_PATTERN.exec(entry.name)
      if (!matched) {
        skipped += 1
        continue
      }
      const bookId = matched[1]
      const entryPath = path.join(this.trashRoot, entry.name)
      try {
        await inspectImportPath(entryPath, 'directory')
      } catch {
        skipped += 1
        continue
      }
      const manifest = await readManifest(entryPath, bookId)
      if (manifest === 'empty') {
        await rm(entryPath, { recursive: true, force: true })
        cleaned += 1
        continue
      }
      if (!manifest) {
        skipped += 1
        continue
      }
      if (this.books.exists(bookId)) {
        const ok = await this.restoreStaged(entryPath, bookId, manifest.coverFiles)
        if (!ok) throw new AppError('STORAGE_FAILED', '无法还原未完成的彻底删除目录。')
        restored += 1
      } else {
        await this.cleanupStaged(entryPath, bookId)
        cleaned += 1
      }
    }
    return Object.freeze({ restored, cleaned, skipped })
  }
}

export async function recoverPurgeTrash(userDataPath: string, books: PurgeBookRepository): Promise<PurgeRecoveryReport> {
  return new TrashPurgeService(userDataPath, books).recover()
}
