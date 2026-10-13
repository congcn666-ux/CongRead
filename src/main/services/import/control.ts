import { constants, type Stats } from 'node:fs'
import { open } from 'node:fs/promises'
import type { Book } from '../../../shared/models'
import { MAX_CANONICAL_TEXT_UNITS } from '../../../shared/models'
import { ImportError } from './errors'
import { inspectImportPath } from './source'

function same(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size &&
    left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs
}

/** Small metadata only: bounded allocation, no links, one stable read-only capability. */
export async function readImportControl(filePath: string, maximum: number): Promise<{ value: unknown; identity: Stats } | null> {
  let before: Stats
  try { before = (await inspectImportPath(filePath, 'file')).stats } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    throw new ImportError('STORAGE_FAILED')
  }
  if (before.size < 1 || before.size > maximum || before.nlink !== 1) throw new ImportError('INVALID_CONTENT')
  const flags = constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK)
  const handle = await open(filePath, flags)
  try {
    if (!same(before, await handle.stat())) throw new ImportError('PATH_NOT_ALLOWED')
    const bytes = Buffer.alloc(before.size + 1)
    let length = 0
    while (length < bytes.length) {
      const result = await handle.read(bytes, length, bytes.length - length, length)
      if (result.bytesRead === 0) break
      length += result.bytesRead
    }
    const after = (await inspectImportPath(filePath, 'file')).stats
    if (length !== before.size || !same(before, after) || !same(before, await handle.stat())) throw new ImportError('PATH_NOT_ALLOWED')
    return { value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length))) as unknown, identity: after }
  } catch (error) {
    if (error instanceof ImportError) throw error
    throw new ImportError('INVALID_CONTENT')
  } finally { await handle.close() }
}

export function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
export function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value)
  return actual.length === keys.length && actual.every((key) => keys.includes(key))
}
export function parseImportIntent(value: unknown, id: string): Book {
  if (!record(value) || !exactKeys(value, ['schemaVersion', 'book']) || value.schemaVersion !== 1 || !record(value.book)) {
    throw new ImportError('INVALID_CONTENT')
  }
  const book = value.book, progress = book.progress
  if (!exactKeys(book, ['id', 'title', 'originalFileName', 'originalPath', 'sourceEncoding', 'contentHash', 'contentLength',
    'importedAt', 'lastReadAt', 'progress']) || book.id !== id ||
    typeof book.title !== 'string' || book.title.trim().length === 0 || book.title.length > 1000 ||
    typeof book.originalFileName !== 'string' || book.originalFileName.length < 1 || book.originalFileName.length > 1000 ||
    typeof book.originalPath !== 'string' || book.originalPath.length < 1 || book.originalPath.length > 32767 ||
    (book.sourceEncoding !== 'utf-8' && book.sourceEncoding !== 'gb18030') ||
    typeof book.contentHash !== 'string' || !/^[0-9a-f]{64}$/.test(book.contentHash) ||
    typeof book.contentLength !== 'number' || !Number.isSafeInteger(book.contentLength) || book.contentLength < 1 || book.contentLength > MAX_CANONICAL_TEXT_UNITS ||
    typeof book.importedAt !== 'string' || !Number.isFinite(Date.parse(book.importedAt)) || new Date(book.importedAt).toISOString() !== book.importedAt ||
    book.lastReadAt !== null || !record(progress) || !exactKeys(progress, ['anchorOffset', 'percentage', 'updatedAt']) ||
    progress.anchorOffset !== 0 || progress.percentage !== 0 || progress.updatedAt !== null) throw new ImportError('INVALID_CONTENT')
  return value.book as unknown as Book
}
