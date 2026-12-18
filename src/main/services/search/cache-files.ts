import { randomUUID } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdir, open, readdir, rename, rmdir, unlink } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isSearchHash } from '../../../shared/search'
import { StorageError } from '../../db/connection'
import { AppError } from '../errors'
import { inspectImportPath, normalizeImportPath } from '../import/source'
import { IMPORT_DIRECTORY_ID } from '../import/workspace'
import { cachePublications, publishedCacheAccess } from './cache-access'
import { SEARCH_CACHE_APPLICATION_ID } from './repository'

export const MAX_SEARCH_CACHE_BYTES = 512 * 1024 * 1024
export interface CacheFile { readonly filename: string; readonly identity: BigIntStats }
type FileStamp = Pick<BigIntStats, 'dev' | 'ino' | 'size' | 'ctimeNs' | 'mtimeNs'>
function stamp(stats: BigIntStats): Readonly<FileStamp> {
  return Object.freeze({ dev: stats.dev, ino: stats.ino, size: stats.size, ctimeNs: stats.ctimeNs, mtimeNs: stats.mtimeNs })
}
function identity(left: FileStamp, right: FileStamp): boolean { return left.dev === right.dev && left.ino === right.ino }
function unchanged(left: FileStamp, right: FileStamp): boolean {
  return identity(left, right) && left.size === right.size && left.ctimeNs === right.ctimeNs && left.mtimeNs === right.mtimeNs
}
function missing(error: unknown): boolean { return (error as NodeJS.ErrnoException)?.code === 'ENOENT' }
function reject(): never { throw new StorageError('FAILED') }
function checkCancellation(signal?: AbortSignal): void {
  if (signal?.aborted) throw new AppError('CANCELLED', '索引任务已取消。')
}
function validateBookId(id: string): void {
  if (typeof id !== 'string' || !IMPORT_DIRECTORY_ID.test(id)) throw new AppError('INVALID_REQUEST', '搜索缓存标识无效。')
}
async function absent(filename: string): Promise<void> {
  try { await lstat(filename) } catch (error) { if (missing(error)) return; throw error }
  reject()
}
async function inspect(filename: string, kind: 'file' | 'directory'): Promise<BigIntStats> {
  await inspectImportPath(filename, kind)
  // NTFS IDs can exceed Number.MAX_SAFE_INTEGER. Never round an identity used as a capability.
  const stats = await lstat(filename, { bigint: true })
  if (stats.isSymbolicLink() || !(kind === 'file' ? stats.isFile() : stats.isDirectory())) reject()
  return stats
}
async function file(filename: string): Promise<BigIntStats> {
  const stats = await inspect(filename, 'file')
  if (stats.nlink !== 1n || stats.size > BigInt(MAX_SEARCH_CACHE_BYTES)) reject()
  return stats
}
/** Bounded header read through one verified read-only capability; not arbitrary SQLite opening. */
async function header(filename: string): Promise<BigIntStats> {
  const before = await file(filename)
  if (before.size < 100n) reject()
  const flags = constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK)
  const handle = await open(filename, flags)
  try {
    if (!unchanged(before, await handle.stat({ bigint: true }))) reject()
    const bytes = Buffer.alloc(100)
    let offset = 0
    while (offset < bytes.length) {
      const result = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (!result.bytesRead) reject()
      offset += result.bytesRead
    }
    if (bytes.subarray(0, 16).toString('binary') !== 'SQLite format 3\0' || bytes.readUInt32BE(68) !== SEARCH_CACHE_APPLICATION_ID ||
      !unchanged(before, await handle.stat({ bigint: true })) || !unchanged(before, await file(filename))) reject()
    return before
  } finally { await handle.close() }
}

/** One controlled cache root, independent of books and the fact database. */
export class SearchCacheFiles {
  private constructor(readonly directory: string, private readonly userData: string,
    private readonly root: BigIntStats, private readonly parent: BigIntStats) {}

  tryReadPublished(bookId: string): (() => void) | null {
    validateBookId(bookId)
    return publishedCacheAccess.tryRead(path.join(this.directory, `${bookId}.sqlite`))
  }

  static async open(userDataPath: string): Promise<SearchCacheFiles> {
    const userData = normalizeImportPath(userDataPath)
    const parent = await inspect(userData, 'directory')
    const directory = path.join(userData, 'search-cache')
    try { await mkdir(directory, { mode: 0o700 }) } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error
    }
    const root = await inspect(directory, 'directory')
    const result = new SearchCacheFiles(directory, userData, root, parent)
    await result.assertRoot()
    return result
  }

  async assertRoot(): Promise<void> {
    const parent = await inspect(this.userData, 'directory')
    const root = await inspect(this.directory, 'directory')
    if (!identity(parent, this.parent) || !identity(root, this.root)) reject()
  }

  async inspectPublished(bookId: string): Promise<CacheFile | null> {
    validateBookId(bookId)
    await this.assertRoot()
    const filename = path.join(this.directory, `${bookId}.sqlite`)
    for (const suffix of ['-journal', '-wal', '-shm']) await absent(filename + suffix)
    let current: BigIntStats
    try { current = await header(filename) } catch (error) { if (missing(error)) return null; throw error }
    await this.assertRoot()
    return Object.freeze({ filename, identity: current })
  }

  /** Batch read-only listing for library-wide queries; caller must verify assertRoot() before and after. */
  async listDirectoryNames(): Promise<ReadonlySet<string>> {
    await this.assertRoot()
    return new Set(await readdir(this.directory))
  }

  /** Inspect one published cache inside an already-verified root without repeating ancestor path walks. */
  async inspectPublishedInRoot(bookId: string, names: ReadonlySet<string>): Promise<CacheFile | null> {
    validateBookId(bookId)
    const base = `${bookId}.sqlite`
    if (names.has(`${base}-journal`) || names.has(`${base}-wal`) || names.has(`${base}-shm`)) reject()
    if (!names.has(base)) return null
    const filename = path.join(this.directory, base)
    let before: BigIntStats
    try { before = await lstat(filename, { bigint: true }) } catch (error) { if (missing(error)) return null; throw error }
    if (before.isSymbolicLink() || !before.isFile() || before.nlink !== 1n ||
      before.size < 100n || before.size > BigInt(MAX_SEARCH_CACHE_BYTES)) reject()
    const flags = constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const handle = await open(filename, flags)
    try {
      if (!unchanged(before, await handle.stat({ bigint: true }))) reject()
      const bytes = Buffer.alloc(100)
      let offset = 0
      while (offset < bytes.length) {
        const result = await handle.read(bytes, offset, bytes.length - offset, offset)
        if (!result.bytesRead) reject()
        offset += result.bytesRead
      }
      if (bytes.subarray(0, 16).toString('binary') !== 'SQLite format 3\0' || bytes.readUInt32BE(68) !== SEARCH_CACHE_APPLICATION_ID ||
        !unchanged(before, await handle.stat({ bigint: true }))) reject()
      return Object.freeze({ filename, identity: before })
    } finally { await handle.close() }
  }

  /** Repair-only capability: a damaged header is not opened as SQLite or silently discarded. */
  async inspectRepairTarget(bookId: string): Promise<CacheFile | null> {
    validateBookId(bookId)
    await this.assertRoot()
    const filename = path.join(this.directory, `${bookId}.sqlite`)
    for (const suffix of ['-journal', '-wal', '-shm']) await absent(filename + suffix)
    let current: BigIntStats
    try { current = await file(filename) } catch (error) { if (missing(error)) return null; throw error }
    await this.assertRoot()
    return Object.freeze({ filename, identity: current })
  }

  async create(bookId: string, contentHash: string): Promise<SearchCacheWorkspace> {
    validateBookId(bookId)
    if (!isSearchHash(contentHash)) throw new AppError('INVALID_REQUEST', '搜索缓存输入无效。')
    await this.assertRoot()
    const directory = path.join(this.directory, `${randomUUID()}.tmp`)
    await mkdir(directory, { mode: 0o700 })
    const folder = await inspect(directory, 'directory')
    const filename = path.join(directory, 'index.sqlite')
    const handle = await open(filename, 'wx', 0o600)
    let owned: BigIntStats
    try { owned = await handle.stat({ bigint: true }) } finally { await handle.close() }
    const workspace = new SearchCacheWorkspace(this, bookId, contentHash, directory, filename, folder, owned)
    try { await workspace.assertOwned() } catch (error) { await workspace.cleanup(); throw error }
    return workspace
  }
}

/** The worker may modify only the reserved file; publication is owned by Main after worker exit. */
export class SearchCacheWorkspace {
  private published = false
  private retained = false
  constructor(private readonly owner: SearchCacheFiles, readonly bookId: string, readonly contentHash: string,
    readonly directory: string, readonly filename: string, private readonly folder: BigIntStats, private readonly reserved: BigIntStats) {}

  private assertNamespace(): void {
    validateBookId(this.bookId)
    if (!isSearchHash(this.contentHash)) reject()
    const name = path.basename(this.directory)
    if (path.dirname(this.directory) !== this.owner.directory || !name.endsWith('.tmp') ||
      !IMPORT_DIRECTORY_ID.test(name.slice(0, -4)) || this.filename !== path.join(this.directory, 'index.sqlite')) reject()
  }

  async assertOwned(): Promise<BigIntStats> {
    this.assertNamespace()
    await this.owner.assertRoot()
    const folder = await inspect(this.directory, 'directory')
    const current = await file(this.filename)
    if (!identity(folder, this.folder) || !identity(current, this.reserved)) reject()
    return current
  }

  /** Copy bytes through pinned handles, retaining our reserved inode; never write the published file. */
  async seedFrom(previous: CacheFile, signal?: AbortSignal): Promise<void> {
    await this.copyFrom(previous, signal, true)
  }

  private async copyFrom(previous: CacheFile, signal: AbortSignal | undefined, requireHeader: boolean): Promise<void> {
    const sourceName = previous.filename, expected = stamp(previous.identity)
    if (sourceName !== path.join(this.owner.directory, `${this.bookId}.sqlite`)) reject()
    checkCancellation(signal)
    const inspectSource = () => requireHeader ? this.owner.inspectPublished(this.bookId) : this.owner.inspectRepairTarget(this.bookId)
    const current = await inspectSource()
    if (!current || !unchanged(current.identity, expected)) reject()
    const owned = await this.assertOwned()
    if (owned.size !== 0n || this.published) reject()
    const noFollow = process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK
    const source = await open(sourceName, constants.O_RDONLY | noFollow)
    try {
      if (!unchanged(await source.stat({ bigint: true }), expected)) reject()
      const target = await open(this.filename, constants.O_RDWR | noFollow)
      try {
        const targetStart = await target.stat({ bigint: true })
        if (!unchanged(targetStart, owned) || targetStart.nlink !== 1n) reject()
        await this.assertOwned(); checkCancellation(signal)
        const bytes = Buffer.alloc(64 * 1024), size = Number(expected.size)
        let position = 0
        while (position < size) {
          checkCancellation(signal)
          const read = await source.read(bytes, 0, Math.min(bytes.length, size - position), position)
          if (read.bytesRead <= 0) reject()
          let written = 0
          while (written < read.bytesRead) {
            checkCancellation(signal)
            const result = await target.write(bytes, written, read.bytesRead - written, position + written)
            if (result.bytesWritten <= 0) reject()
            written += result.bytesWritten
          }
          position += read.bytesRead
        }
        checkCancellation(signal)
        await target.sync()
        const end = await target.stat({ bigint: true }), actual = await this.assertOwned()
        const latest = await inspectSource()
        if (!unchanged(end, actual) || end.size !== expected.size || !unchanged(await source.stat({ bigint: true }), expected) ||
          !latest || !unchanged(latest.identity, expected)) reject()
        checkCancellation(signal)
      } finally { await target.close() }
    } finally { await source.close() }
  }

  async publish(enterCommit: () => boolean, expectedPrevious?: CacheFile | null, signal?: AbortSignal): Promise<void> {
    this.assertNamespace()
    const destination = path.join(this.owner.directory, `${this.bookId}.sqlite`)
    const expected = expectedPrevious ? Object.freeze({ filename: expectedPrevious.filename, identity: stamp(expectedPrevious.identity) }) : expectedPrevious
    if (expected && expected.filename !== destination) reject()
    await cachePublications.write(destination, signal, async () => {
      const prepared = await this.preparedPublication(), inspectTarget = () => this.owner.inspectPublished(this.bookId)
      const previous = await inspectTarget()
      if (expected === null && previous !== null || expected && (!previous || !unchanged(previous.identity, expected.identity))) reject()
      await this.replacePrepared(destination, prepared, previous, inspectTarget, enterCommit, signal)
    })
  }

  async preparedPublication(): Promise<BigIntStats> {
    const prepared = await this.assertOwned()
    const inspected = await header(this.filename)
    if (!unchanged(prepared, inspected) || JSON.stringify((await readdir(this.directory)).sort()) !== '["index.sqlite"]') reject()
    const database = new DatabaseSync(this.filename, { readOnly: true, allowExtension: false, defensive: true,
      enableDoubleQuotedStringLiterals: false })
    try {
      database.exec('PRAGMA trusted_schema=OFF')
      const books = database.prepare('SELECT book_id, content_hash, index_version FROM search_books LIMIT 2').all()
      if (books.length !== 1 || books[0].book_id !== this.bookId || books[0].content_hash !== this.contentHash || books[0].index_version !== 1) reject()
    } finally { database.close() }
    return prepared
  }

  private async replacePrepared(destination: string, prepared: BigIntStats, previous: CacheFile | null,
    inspectTarget: () => Promise<CacheFile | null>, enterCommit: () => boolean, signal?: AbortSignal): Promise<void> {
    await publishedCacheAccess.write(destination, signal, async () => {
      // Revalidate after the last SQLite reader has exited, immediately before entering commit.
      if (!unchanged(prepared, await this.assertOwned()) || JSON.stringify(await readdir(this.directory)) !== '["index.sqlite"]') reject()
      const latest = await inspectTarget()
      if (previous ? !latest || !unchanged(previous.identity, latest.identity) : latest !== null) reject()
      checkCancellation(signal)
      if (!enterCommit()) throw new AppError('CANCELLED', '索引任务已取消。')
      try { await rename(this.filename, destination) } catch (error) {
        // A rename may take effect before its caller receives an error. Recognize only our own inode.
        const actual = await this.owner.inspectPublished(this.bookId).catch(() => null)
        if (!actual || !identity(prepared, actual.identity)) throw error
      }
      this.published = true
    })
  }

  /** Explicit recovery only: retain old bytes before replacement, including unrecognizable headers/schema. */
  async publishRepair(enterCommit: () => boolean, expectedPrevious: CacheFile | null, signal?: AbortSignal): Promise<void> {
    this.assertNamespace()
    const destination = path.join(this.owner.directory, `${this.bookId}.sqlite`)
    const expected = expectedPrevious ? Object.freeze({ filename: expectedPrevious.filename, identity: stamp(expectedPrevious.identity) }) : null
    if (expected && expected.filename !== destination) reject()
    await cachePublications.write(destination, signal, async () => {
      checkCancellation(signal)
      const prepared = await this.preparedPublication(), previous = await this.owner.inspectRepairTarget(this.bookId)
      const matches = (current: CacheFile | null) => expected ? current !== null && unchanged(current.identity, expected.identity) : current === null
      if (!matches(previous)) reject()
      let retained: SearchCacheWorkspace | undefined
      try {
        if (previous) {
          retained = await this.owner.create(this.bookId, this.contentHash)
          await retained.copyFrom(previous, signal, false)
        }
        const current = await this.assertOwned(), latest = await this.owner.inspectRepairTarget(this.bookId)
        if (!unchanged(prepared, current) || !matches(latest)) reject()
        checkCancellation(signal)
        await retained?.sealRetention()
        await this.replacePrepared(destination, prepared, previous, () => this.owner.inspectRepairTarget(this.bookId), enterCommit, signal)
      } finally { await retained?.cleanup() }
    })
  }

  /** The retained directory is intentionally never swept as a temporary workspace. */
  private async sealRetention(): Promise<void> {
    const prepared = await this.assertOwned()
    if (this.published || this.retained || JSON.stringify((await readdir(this.directory)).sort()) !== '["index.sqlite"]') reject()
    const destination = path.join(this.owner.directory, `${this.bookId}.${randomUUID()}.retained`)
    await absent(destination)
    await this.owner.assertRoot()
    const valid = async () => {
      const folder = await inspect(destination, 'directory'), copied = await file(path.join(destination, 'index.sqlite'))
      return identity(folder, this.folder) && unchanged(copied, prepared)
    }
    try { await rename(this.directory, destination) } catch (error) {
      if (!await valid().catch(() => false)) throw error
    }
    if (!await valid()) reject()
    this.retained = true
  }

  /** Nonrecursive and ownership checked; unknown journal/files and replaced parents are preserved. */
  async cleanup(): Promise<boolean> {
    try {
      if (this.retained) return false
      this.assertNamespace()
      await this.owner.assertRoot()
      const folder = await inspect(this.directory, 'directory')
      if (!identity(folder, this.folder)) return false
      const entries = await readdir(this.directory)
      if (entries.some((entry) => entry !== 'index.sqlite')) return false
      if (entries.includes('index.sqlite')) {
        if (this.published) return false
        await this.assertOwned()
        await unlink(this.filename)
      }
      await rmdir(this.directory)
      return true
    } catch { return false }
  }
}
