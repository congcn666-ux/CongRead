import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, type BigIntStats } from 'node:fs'
import path from 'node:path'
import { isBookFormat, type BookFormat } from '../../../shared/domain'
import { MAX_BOOK_BYTES, parseLibraryData } from '../../../shared/models'
import { isSearchHash, isSearchIdentifier, isSearchText } from '../../../shared/search'
import { AppError } from '../errors'
import { normalizeImportPath } from '../import/source'

export interface IndexFactSnapshot {
  readonly id: string
  readonly format: BookFormat
  readonly title: string
  readonly contentHash: string
  readonly contentLength: number
  readonly deletedAt: string | null
  readonly revision: string
}
function corrupt(): never { throw new AppError('STORAGE_FAILED', '书籍索引事实暂不可用。') }
export function createIndexFactSnapshot(value: {
  readonly id: unknown; readonly format: unknown; readonly title: unknown; readonly contentHash: unknown
  readonly contentLength: unknown; readonly deletedAt: unknown
}): IndexFactSnapshot {
  if (!isSearchIdentifier(value.id) || !isBookFormat(value.format) || typeof value.title !== 'string' ||
    value.title.trim().length === 0 || value.title.length > 1000 || !isSearchText(value.title) || !isSearchHash(value.contentHash) ||
    typeof value.contentLength !== 'number' || !Number.isSafeInteger(value.contentLength) || value.contentLength < 0 || value.contentLength > MAX_BOOK_BYTES ||
    (value.deletedAt !== null && (typeof value.deletedAt !== 'string' || !Number.isFinite(Date.parse(value.deletedAt)) ||
      new Date(value.deletedAt).toISOString() !== value.deletedAt))) corrupt()
  const facts = { id: value.id, format: value.format, title: value.title, contentHash: value.contentHash,
    contentLength: value.contentLength, deletedAt: value.deletedAt }
  return Object.freeze({ ...facts, revision: createHash('sha256').update(JSON.stringify(facts)).digest('hex') })
}

export const MAX_LEGACY_INDEX_FACT_BYTES = 16 * 1024 * 1024
function same(left: BigIntStats, right: BigIntStats): boolean {
  return (['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'] as const).every((key) => left[key] === right[key])
}
/** Compatibility only. Normal SQLite uses a small SELECT; never scan book bodies at a publication gate. */
export function readLegacyIndexFactSnapshot(userData: string, bookId: string): IndexFactSnapshot {
  if (!isSearchIdentifier(bookId)) throw new AppError('INVALID_REQUEST', '书籍标识无效。')
  let handle: number | undefined
  try {
    const filename = path.join(normalizeImportPath(userData), 'library.json'), root = path.parse(filename).root
    let current = root
    for (const part of filename.slice(root.length).split(path.sep)) {
      current = path.join(current, part)
      if (lstatSync(current).isSymbolicLink()) corrupt()
    }
    const canonical = realpathSync(filename)
    if ((process.platform === 'win32' ? canonical.toLowerCase() : canonical) !==
      (process.platform === 'win32' ? filename.toLowerCase() : filename)) corrupt()
    const before = lstatSync(filename, { bigint: true })
    if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(MAX_LEGACY_INDEX_FACT_BYTES)) corrupt()
    handle = openSync(filename, constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK))
    if (!same(before, fstatSync(handle, { bigint: true }))) corrupt()
    const bytes = Buffer.alloc(Number(before.size))
    let position = 0
    while (position < bytes.length) {
      const count = readSync(handle, bytes, position, Math.min(64 * 1024, bytes.length - position), position)
      if (!count) corrupt()
      position += count
    }
    if (!same(before, fstatSync(handle, { bigint: true })) || !same(before, lstatSync(filename, { bigint: true }))) corrupt()
    const library = parseLibraryData(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)))
    if (!library) corrupt()
    const book = library.books.find((candidate) => candidate.id === bookId)
    if (!book) throw new AppError('BOOK_NOT_FOUND', '这本书已不在书架中。')
    return createIndexFactSnapshot({ ...book, format: 'txt', deletedAt: null })
  } catch (error) {
    if (error instanceof AppError) throw error
    return corrupt()
  } finally { if (handle !== undefined) closeSync(handle) }
}
