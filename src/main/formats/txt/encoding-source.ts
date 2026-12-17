import { createHash, randomUUID } from 'node:crypto'
import { linkSync, unlinkSync } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import path from 'node:path'
import type { Book } from '../../../shared/models'
import { openBookCanonical } from '../../services/chapters/canonical-capability'
import { digestCanonicalFile } from '../../services/import/digest'
import { ImportError } from '../../services/import/errors'
import { openImportSource, openStoredTxtSource, type OpenedImportSource } from '../../services/import/source'
import { readCanonicalTxt } from './stream'

export type EncodingSourceState = 'available' | 'missing' | 'mismatch' | 'invalid'

async function matchesBook(source: OpenedImportSource, book: Book, signal: AbortSignal, copy?: FileHandle) {
  const hash = createHash('sha256')
  let length = 0
  for await (const text of readCanonicalTxt(source, book.sourceEncoding, signal, {
    onRawChunk: copy && (bytes => copy.writeFile(bytes)),
  })) {
    hash.update(text)
    length += text.length
  }
  return length === book.contentLength && hash.digest('hex') === book.contentHash
}

export async function ensureEncodingSource(userData: string, book: Book): Promise<EncodingSourceState> {
  const directory = path.join(userData, 'books', book.id)
  const signal = new AbortController().signal
  let canonical: ReturnType<typeof openBookCanonical> | undefined
  let source: OpenedImportSource | undefined
  try {
    canonical = openBookCanonical(userData, book.id)
    const digest = await digestCanonicalFile(path.join(directory, 'content.txt'), signal)
    if (digest.contentHash !== book.contentHash || digest.contentLength !== book.contentLength) return 'invalid'
    try {
      source = await openStoredTxtSource(directory)
    } catch (error) {
      if (!(error instanceof ImportError && error.code === 'FILE_NOT_FOUND')) return 'invalid'
    }
    if (source) {
      const matches = await matchesBook(source, book, signal)
      canonical.assertCurrent()
      return matches ? 'available' : 'invalid'
    }

    if (!book.originalPath) return 'missing'
    // A migrated record pointing at its own normalized copy is not an original.
    if (!path.relative(path.join(directory, 'content.txt'), book.originalPath) ||
        (process.platform === 'win32' && /^[\\/]{2}/.test(book.originalPath))) return 'invalid'
    source = await openImportSource(book.originalPath)
    canonical.assertCurrent()
    const temporary = path.join(directory, `.source-${randomUUID()}.tmp`)
    const copy = await open(temporary, 'wx')
    try {
      try {
        if (!await matchesBook(source, book, signal, copy)) return 'mismatch'
        await copy.sync()
      } finally { await copy.close() }
      canonical.assertCurrent()
      // Exclusive publication: never replace another request's copy.
      try {
        linkSync(temporary, path.join(directory, 'source.bin'))
        return 'available'
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
    } finally { unlinkSync(temporary) }
    const stored = await openStoredTxtSource(directory)
    try {
      const matches = await matchesBook(stored, book, signal)
      canonical.assertCurrent()
      return matches ? 'available' : 'invalid'
    } finally { await stored.close() }
  } catch (error) {
    if (error instanceof ImportError && error.code === 'FILE_NOT_FOUND') return 'missing'
    return 'invalid'
  } finally {
    canonical?.close()
    await source?.close()
  }
}
