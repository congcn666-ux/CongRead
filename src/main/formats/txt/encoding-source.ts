import { createHash, randomUUID } from 'node:crypto'
import { linkSync, unlinkSync } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import path from 'node:path'
import type { Book } from '../../../shared/models'
import type { EncodingSourceState } from '../../../shared/encoding'
import { openBookCanonical } from '../../services/chapters/canonical-capability'
import { digestCanonicalFile } from '../../services/import/digest'
import { ImportError } from '../../services/import/errors'
import { openImportSource, openStoredTxtSource, type OpenedImportSource } from '../../services/import/source'
import { checkTxtAbort, readCanonicalTxt } from './stream'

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

/** Keep the verified handle open for the caller, including when another request published first. */
export async function openEncodingSource(userData: string, book: Book, signal = new AbortController().signal): Promise<OpenedImportSource | Exclude<EncodingSourceState, 'available'>> {
  const directory = path.join(userData, 'books', book.id)
  checkTxtAbort(signal)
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
    if (!source) {
      const status = await recoverOriginal(directory, book, signal, canonical.assertCurrent)
      if (status !== 'available') return status
      source = await openStoredTxtSource(directory)
    }
    if (!await matchesBook(source, book, signal)) return 'invalid'
    canonical.assertCurrent()
    const verified = source
    source = undefined
    return verified
  } catch (error) {
    checkTxtAbort(signal)
    if (error instanceof ImportError && error.code === 'FILE_NOT_FOUND') return 'missing'
    return 'invalid'
  } finally {
    canonical?.close()
    await source?.close()
  }
}

async function recoverOriginal(directory: string, book: Book, signal: AbortSignal, assertCurrent: () => void): Promise<EncodingSourceState> {
  if (!book.originalPath) return 'missing'
  // A migrated record pointing at its own normalized copy is not an original.
  if (!path.relative(path.join(directory, 'content.txt'), book.originalPath) ||
      (process.platform === 'win32' && /^[\\/]{2}/.test(book.originalPath))) return 'invalid'
  const source = await openImportSource(book.originalPath)
  try {
    assertCurrent()
    const temporary = path.join(directory, `.source-${randomUUID()}.tmp`)
    const copy = await open(temporary, 'wx')
    try {
      try {
        if (!await matchesBook(source, book, signal, copy)) return 'mismatch'
        await copy.sync()
      } finally { await copy.close() }
      assertCurrent()
      // Exclusive publication: never replace another request's copy.
      try {
        linkSync(temporary, path.join(directory, 'source.bin'))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
    } finally { unlinkSync(temporary) }
    return 'available'
  } finally { await source.close() }
}
