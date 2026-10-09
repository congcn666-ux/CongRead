import { open, type FileHandle } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import path from 'node:path'
import type { BookContent } from '../../../shared/models'
import { MAX_BOOK_BYTES } from '../../../shared/models'
import { createTxtLocator, isTxtLocatorWithinBounds, LocatorValidationError, type TxtLocator } from '../../../shared/locator'
import { titleFromFileName } from '../../../shared/text'
import { ImportError } from '../../services/import/errors'
import { digestTxtSource } from '../../services/import/digest'
import type { BookFormatAdapter, Chapter, ImportedBook, ImportContext, ImportSource, ProbeResult,
  SearchDocument } from '../contracts'
import { MAX_IMPORT_HEADER_BYTES } from '../contracts'
import { assertTxtHeader } from './probe'
import { checkTxtAbort as checkAbort, readCanonicalTxt } from './stream'

export interface TxtBookAccess {
  readonly read: (bookId: string) => Promise<BookContent>
}

function validateSource(source: ImportSource): void {
  if (!source || typeof source.filePath !== 'string' || !path.isAbsolute(source.filePath) ||
    typeof source.fileName !== 'string' || source.fileName.length === 0 ||
    !Number.isSafeInteger(source.byteLength) || source.byteLength < 0 ||
    !(source.header instanceof Uint8Array) || source.header.byteLength > MAX_IMPORT_HEADER_BYTES ||
    (source.readChunks !== undefined && typeof source.readChunks !== 'function')) {
    throw new ImportError('INVALID_REQUEST')
  }
  if (source.byteLength === 0) throw new ImportError('EMPTY_FILE')
  if (source.byteLength > MAX_BOOK_BYTES) throw new ImportError('CONTENT_TOO_LARGE')
}

async function writeAll(handle: FileHandle, bytes: Uint8Array, signal: AbortSignal): Promise<void> {
  let offset = 0
  while (offset < bytes.byteLength) {
    checkAbort(signal)
    const { bytesWritten } = await handle.write(bytes, offset, bytes.byteLength - offset)
    if (bytesWritten === 0) throw new ImportError('STORAGE_FAILED')
    offset += bytesWritten
  }
}

export class TxtFormatAdapter implements BookFormatAdapter<'txt'> {
  readonly format = 'txt' as const

  constructor(private readonly books: TxtBookAccess) {}

  async probe(source: ImportSource): Promise<ProbeResult<'txt'>> {
    validateSource(source)
    if (path.extname(source.fileName).toLowerCase() !== '.txt') return { matched: false }
    assertTxtHeader(source.header, source.byteLength)
    return { matched: true, format: 'txt' }
  }

  async import(source: ImportSource, context: ImportContext): Promise<ImportedBook<'txt'>> {
    validateSource(source)
    if (path.extname(source.fileName).toLowerCase() !== '.txt') throw new ImportError('UNSUPPORTED_FORMAT')
    if (!path.isAbsolute(context.temporaryDirectory)) throw new ImportError('INVALID_REQUEST')
    checkAbort(context.signal)
    context.reportProgress(0, source.byteLength)
    const decoded = await digestTxtSource(source, context.signal, {
      onRawChunk: (_chunk, completed) => context.reportProgress(completed, source.byteLength),
    })
    checkAbort(context.signal)
    let raw: FileHandle | undefined, content: FileHandle | undefined
    try {
      raw = await open(path.join(context.temporaryDirectory, 'source.bin'), 'wx')
      content = await open(path.join(context.temporaryDirectory, 'content.txt'), 'wx')
      const rawHandle = raw, contentHandle = content, writtenHash = createHash('sha256')
      for await (const text of readCanonicalTxt(source, decoded.sourceEncoding, context.signal, {
        onRawChunk: (chunk) => writeAll(rawHandle, chunk, context.signal),
      })) {
        await writeAll(contentHandle, Buffer.from(text, 'utf8'), context.signal)
        writtenHash.update(text, 'utf8')
      }
      checkAbort(context.signal)
      if (writtenHash.digest('hex') !== decoded.contentHash) throw new ImportError('INVALID_CONTENT')
    } catch (error) {
      checkAbort(context.signal)
      if (error instanceof ImportError) throw error
      throw new ImportError('STORAGE_FAILED', { cause: error })
    } finally {
      const closed = await Promise.allSettled([raw?.close(), content?.close()])
      if (closed.some((result) => result.status === 'rejected')) {
        checkAbort(context.signal)
        throw new ImportError('STORAGE_FAILED')
      }
    }
    return Object.freeze({
      format: this.format, title: titleFromFileName(source.fileName), author: null, description: null,
      sourceEncoding: decoded.sourceEncoding, contentLength: decoded.contentLength,
      initialLocator: Object.freeze(createTxtLocator(0, decoded.contentLength)),
      assets: Object.freeze([
        Object.freeze({ role: 'source' as const, relativePath: 'source.bin', mimeType: 'application/octet-stream' }),
        Object.freeze({ role: 'content' as const, relativePath: 'content.txt', mimeType: 'text/plain; charset=utf-8' }),
      ]),
    })
  }

  async getNavigation(bookId: string): Promise<readonly Chapter<'txt'>[]> {
    const { book, text } = await this.books.read(bookId)
    // MVP books have a real whole-book root; chapter analysis is owned by module F01.
    return Object.freeze([Object.freeze({ id: `${book.id}:root`, title: book.title, level: 0, order: 0,
      locator: Object.freeze(createTxtLocator(0, text.length)) })])
  }

  async *getSearchDocuments(bookId: string): AsyncIterable<SearchDocument<'txt'>> {
    const { book, text } = await this.books.read(bookId)
    // Keep the logical document intact; the indexing service owns token/chunk boundaries.
    yield Object.freeze({ id: `${book.id}:content`, bookId: book.id, text,
      locator: Object.freeze(createTxtLocator(0, text.length)) })
  }

  async resolveLocator(bookId: string, locator: TxtLocator): Promise<TxtLocator> {
    const { text } = await this.books.read(bookId)
    if (!isTxtLocatorWithinBounds(locator, text.length)) throw new LocatorValidationError('Invalid TXT position')
    const quote = locator.quote === undefined ? undefined : Object.freeze({ ...locator.quote })
    return Object.freeze(createTxtLocator(locator.offset, text.length, quote))
  }
}
