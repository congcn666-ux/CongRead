import type { Stats } from 'node:fs'
import { lstat, mkdir, open, readdir, rename, rm, unlink } from 'node:fs/promises'
import path from 'node:path'
import type { Book } from '../../../shared/models'
import { MAX_BOOK_BYTES } from '../../../shared/models'
import type { ImportedAsset } from '../../formats/contracts'
import { ImportError } from './errors'
import { inspectImportPath, normalizeImportPath } from './source'

export const IMPORT_INTENT_FILE = 'import.pending.json'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
function sameDirectory(left: Stats, right: Stats): boolean { return left.dev === right.dev && left.ino === right.ino }
function sameFile(left: Stats, right: Stats): boolean {
  return sameDirectory(left, right) && left.size === right.size && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs
}
function missing(error: unknown): boolean { return (error as NodeJS.ErrnoException)?.code === 'ENOENT' }

async function ensureAbsent(candidate: string): Promise<void> {
  try { await lstat(candidate) } catch (error) { if (missing(error)) return; throw error }
  throw new ImportError('STORAGE_FAILED')
}

async function ensureDirectory(candidate: string): Promise<Stats> {
  const root = path.parse(candidate).root, parts = candidate.slice(root.length).split(path.sep).filter(Boolean)
  await inspectImportPath(root, 'directory')
  let current = root
  for (const part of parts) {
    current = path.join(current, part)
    try { await lstat(current) } catch (error) {
      if (!missing(error)) throw error
      try { await mkdir(current, { recursive: false, mode: 0o700 }) } catch (creationError) {
        if ((creationError as NodeJS.ErrnoException)?.code !== 'EEXIST') throw creationError
      }
    }
    await inspectImportPath(current, 'directory')
  }
  return (await inspectImportPath(candidate, 'directory')).stats
}

/** One exclusively owned directory on the same volume as its final location. */
export class ImportWorkspace {
  private published = false
  private readonly assetIdentities = new Map<string, Stats>()
  private intentIdentity: Stats | undefined
  readonly temporaryDirectory: string
  readonly bookDirectory: string

  private constructor(private readonly booksRoot: string, readonly id: string,
    private readonly rootIdentity: Stats, private readonly identity: Stats) {
    this.bookDirectory = path.join(booksRoot, id)
    this.temporaryDirectory = `${this.bookDirectory}.tmp`
  }

  static async create(userDataPath: string, id: string): Promise<ImportWorkspace> {
    if (!UUID.test(id)) throw new ImportError('INVALID_REQUEST')
    const booksRoot = path.join(normalizeImportPath(userDataPath), 'books'), rootIdentity = await ensureDirectory(booksRoot)
    const destination = path.join(booksRoot, id), temporary = `${destination}.tmp`
    await ensureAbsent(destination)
    await mkdir(temporary, { recursive: false, mode: 0o700 })
    const { stats } = await inspectImportPath(temporary, 'directory')
    const workspace = new ImportWorkspace(booksRoot, id, rootIdentity, stats)
    await workspace.assertOwned()
    return workspace
  }

  async assertOwned(): Promise<void> {
    const root = await inspectImportPath(this.booksRoot, 'directory')
    const owned = await inspectImportPath(this.published ? this.bookDirectory : this.temporaryDirectory, 'directory')
    if (!sameDirectory(root.stats, this.rootIdentity) || !sameDirectory(owned.stats, this.identity)) {
      throw new ImportError('PATH_NOT_ALLOWED')
    }
  }

  async validateAssets(assets: readonly ImportedAsset[]): Promise<void> {
    await this.assertOwned()
    if (!Array.isArray(assets) || assets.length !== 2) throw new ImportError('INVALID_CONTENT')
    const expected = new Map([['source', ['source.bin', 'application/octet-stream']],
      ['content', ['content.txt', 'text/plain; charset=utf-8']]])
    const names = new Set<string>()
    for (const asset of assets) {
      const definition = expected.get(asset?.role)
      if (!definition || asset.relativePath !== definition[0] || asset.mimeType !== definition[1] ||
        names.has(asset.relativePath)) throw new ImportError('INVALID_CONTENT')
      names.add(asset.relativePath)
      const { stats } = await inspectImportPath(path.join(this.temporaryDirectory, asset.relativePath), 'file')
      const limit = asset.role === 'source' ? MAX_BOOK_BYTES : MAX_BOOK_BYTES * 4
      if (stats.size <= 0 || stats.size > limit || stats.nlink !== 1) throw new ImportError('INVALID_CONTENT')
      const previous = this.assetIdentities.get(asset.relativePath)
      if (previous && !sameFile(previous, stats)) throw new ImportError('INVALID_CONTENT')
      this.assetIdentities.set(asset.relativePath, stats)
    }
    const entries = await readdir(this.temporaryDirectory)
    if (entries.some((name) => !names.has(name) && name !== IMPORT_INTENT_FILE)) throw new ImportError('INVALID_CONTENT')
    await this.assertOwned()
  }

  private async assertAssetsUnchanged(): Promise<void> {
    if (this.assetIdentities.size !== 2) throw new ImportError('INVALID_CONTENT')
    for (const [name, expected] of this.assetIdentities) {
      const actual = await inspectImportPath(path.join(this.temporaryDirectory, name), 'file')
      if (!sameFile(actual.stats, expected) || actual.stats.nlink !== 1) throw new ImportError('INVALID_CONTENT')
    }
    const intent = await inspectImportPath(path.join(this.temporaryDirectory, IMPORT_INTENT_FILE), 'file')
    if (!this.intentIdentity || !sameFile(intent.stats, this.intentIdentity) || intent.stats.nlink !== 1) {
      throw new ImportError('INVALID_CONTENT')
    }
    const entries = await readdir(this.temporaryDirectory)
    if (entries.length !== 3 || entries.some((name) => !this.assetIdentities.has(name) && name !== IMPORT_INTENT_FILE)) {
      throw new ImportError('INVALID_CONTENT')
    }
  }

  async writeIntent(book: Book): Promise<void> {
    await this.assertOwned()
    if (book.id !== this.id) throw new ImportError('INVALID_REQUEST')
    const handle = await open(path.join(this.temporaryDirectory, IMPORT_INTENT_FILE), 'wx', 0o600)
    try {
      await handle.writeFile(JSON.stringify({ schemaVersion: 1, book }), 'utf8')
      await handle.sync()
    } finally { await handle.close() }
    this.intentIdentity = (await inspectImportPath(path.join(this.temporaryDirectory, IMPORT_INTENT_FILE), 'file')).stats
    await this.assertOwned()
  }

  /** Called only after the single-item repository transaction has committed. */
  async publish(): Promise<void> {
    await this.assertOwned()
    await this.assertAssetsUnchanged()
    await ensureAbsent(this.bookDirectory)
    try { await rename(this.temporaryDirectory, this.bookDirectory) } finally {
      // A filesystem wrapper may report an error after the rename has actually happened.
      try {
        const target = await inspectImportPath(this.bookDirectory, 'directory')
        if (sameDirectory(target.stats, this.identity)) this.published = true
      } catch { /* A failed rename remains owned under its temporary name. */ }
    }
    await this.assertOwned()
  }

  async complete(): Promise<void> {
    await this.assertOwned()
    // Failure to remove a journal must not turn an already readable committed book into failure.
    await unlink(path.join(this.bookDirectory, IMPORT_INTENT_FILE)).catch(() => undefined)
  }

  async cleanup(): Promise<void> {
    await this.assertOwned()
    const target = this.published ? this.bookDirectory : this.temporaryDirectory
    await rm(target, { recursive: true, force: false })
  }
}
