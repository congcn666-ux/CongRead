import { randomUUID } from 'node:crypto'
import { mkdir, open, rename } from 'node:fs/promises'
import path from 'node:path'
import type { SqliteBookRepository } from '../../db/repositories'
import { AppError } from '../errors'
import { inspectImportPath, normalizeImportPath } from '../import/source'
import { IMPORT_DIRECTORY_ID } from '../import/workspace'
import { cachePublications, publishedCacheAccess } from '../search/cache-access'

export const PURGE_TRASH_DIRECTORY = 'trash-purge'
export const PURGE_MANIFEST_FILE = 'manifest.json'
const COVER_FILE_PATTERN = /^covers\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?:\.(?:png|jpg)|-thumb\.png)$/
const PURGE_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

export interface PurgeManifest {
  readonly schemaVersion: 1
  readonly bookId: string
  readonly deletedAt: string
  readonly coverFiles: readonly string[]
}

export interface PurgeStageHooks {
  readonly afterStage?: (stagingDirectory: string) => Promise<void> | void
}

export interface PurgeBookResult {
  readonly bookId: string
  readonly deletedAt: string
  readonly stagingDirectory: string
}

type PurgeBookRepository = Pick<SqliteBookRepository, 'getTrashPurgeTarget' | 'purgeTrashed'>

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
    await mkdir(stagingDirectory, { mode: 0o700 })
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
    return { bookId: purged.bookId, deletedAt: purged.deletedAt, stagingDirectory }
  }
}
