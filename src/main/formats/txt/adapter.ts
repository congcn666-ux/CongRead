import { createReadStream } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { BookContent } from '../../../shared/models'
import { MAX_BOOK_BYTES } from '../../../shared/models'
import { createTxtLocator, isTxtLocatorWithinBounds, LocatorValidationError, type TxtLocator } from '../../../shared/locator'
import { titleFromFileName } from '../../../shared/text'
import { ImportError } from '../../services/import/errors'
import type { BookFormatAdapter, Chapter, ImportedBook, ImportContext, ImportSource, ProbeResult,
  SearchDocument } from '../contracts'
import { MAX_IMPORT_HEADER_BYTES } from '../contracts'
import { decodeText } from './decode'
import { assertTxtHeader } from './probe'

export interface TxtBookAccess {
  readonly read: (bookId: string) => Promise<BookContent>
}

function checkAbort(signal: AbortSignal): void {
  if (signal.aborted) throw new ImportError('CANCELLED')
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

async function readSource(source: ImportSource, context: ImportContext): Promise<Buffer> {
  checkAbort(context.signal)
  const chunks: Buffer[] = []
  let byteLength = 0
  try {
    const stream = source.readChunks?.(context.signal) ??
      createReadStream(source.filePath, { highWaterMark: 64 * 1024, signal: context.signal })
    for await (const chunk of stream as AsyncIterable<Uint8Array>) {
      checkAbort(context.signal)
      byteLength += chunk.byteLength
      if (byteLength > MAX_BOOK_BYTES) throw new ImportError('CONTENT_TOO_LARGE')
      if (byteLength > source.byteLength) throw new ImportError('FILE_NOT_READABLE')
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      context.reportProgress(byteLength, source.byteLength)
    }
    if (byteLength !== source.byteLength) throw new ImportError('FILE_NOT_READABLE')
    return Buffer.concat(chunks, byteLength)
  } catch (error) {
    checkAbort(context.signal)
    if (error instanceof ImportError) throw error
    throw new ImportError('FILE_NOT_READABLE', { cause: error })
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
    const bytes = await readSource(source, context)
    checkAbort(context.signal)
    // Direct Main callers must not be able to bypass the same content check by skipping probe().
    assertTxtHeader(bytes.subarray(0, MAX_IMPORT_HEADER_BYTES), bytes.byteLength)
    let decoded: ReturnType<typeof decodeText>
    try { decoded = decodeText(bytes) } catch (error) {
      throw new ImportError('DECODE_FAILED', { cause: error })
    }
    if (!decoded.text.trim()) throw new ImportError('EMPTY_FILE')
    try {
      await writeFile(path.join(context.temporaryDirectory, 'source.bin'), bytes, { flag: 'wx', signal: context.signal })
      checkAbort(context.signal)
      await writeFile(path.join(context.temporaryDirectory, 'content.txt'), decoded.text,
        { encoding: 'utf8', flag: 'wx', signal: context.signal })
      checkAbort(context.signal)
    } catch (error) {
      checkAbort(context.signal)
      throw new ImportError('STORAGE_FAILED', { cause: error })
    }
    return Object.freeze({
      format: this.format, title: titleFromFileName(source.fileName), author: null, description: null,
      sourceEncoding: decoded.encoding, contentLength: decoded.text.length,
      initialLocator: Object.freeze(createTxtLocator(0, decoded.text.length)),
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
