import { open, type FileHandle } from 'node:fs/promises'
import path from 'node:path'
import { createEpubLocator, type EpubLocator } from '../../../shared/locator'
import { MAX_BOOK_BYTES } from '../../../shared/models'
import { ImportError } from '../../services/import/errors'
import {
  MAX_IMPORT_HEADER_BYTES,
  type BookFormatAdapter,
  type Chapter,
  type ImportContext,
  type ImportSource,
  type ImportedBook,
  type ProbeResult,
  type SearchDocument,
} from '../contracts'
import { readEpubArchive } from './archive'
import { spineRootCfi } from './cfi'
import { indexSanitizedChapter } from './content'
import { parseEpubPackage } from './package'
import { sanitizeEpubChapter } from './sanitize'
import type { EpubBookStore } from './store'

const EPUB_MIMETYPE_BYTES = Buffer.from('application/epub+zip')
const EPUB_MIMETYPE_NAME = Buffer.from('mimetype')
const MIN_EPUB_HEADER_BYTES = 58

function checkAbort(signal: AbortSignal): void {
  if (signal.aborted) throw new ImportError('CANCELLED')
}

function validateSource(source: ImportSource): void {
  if (
    !source || typeof source.filePath !== 'string' || !path.isAbsolute(source.filePath) ||
    typeof source.fileName !== 'string' || source.fileName.length === 0 ||
    !Number.isSafeInteger(source.byteLength) || source.byteLength < 0 ||
    !(source.header instanceof Uint8Array) || source.header.byteLength > MAX_IMPORT_HEADER_BYTES ||
    (source.readChunks !== undefined && typeof source.readChunks !== 'function')
  ) {
    throw new ImportError('INVALID_REQUEST')
  }
  if (source.byteLength === 0) throw new ImportError('EMPTY_FILE')
  if (source.byteLength > MAX_BOOK_BYTES) throw new ImportError('CONTENT_TOO_LARGE')
}

export function assertEpubHeader(header: Uint8Array, byteLength: number): void {
  if (!(header instanceof Uint8Array) || !Number.isSafeInteger(byteLength) || byteLength < 0 ||
    header.byteLength !== Math.min(byteLength, MAX_IMPORT_HEADER_BYTES)) {
    throw new ImportError('INVALID_REQUEST')
  }
  if (byteLength === 0) throw new ImportError('EMPTY_FILE')
  if (byteLength < MIN_EPUB_HEADER_BYTES || header.byteLength < MIN_EPUB_HEADER_BYTES) {
    throw new ImportError('INVALID_CONTENT')
  }
  const bytes = Buffer.from(header.buffer, header.byteOffset, header.byteLength)
  if (
    bytes.readUInt32LE(0) !== 0x04034b50 ||
    bytes.readUInt16LE(8) !== 0 ||
    bytes.readUInt16LE(26) !== EPUB_MIMETYPE_NAME.length ||
    bytes.readUInt16LE(28) !== 0 ||
    !bytes.subarray(30, 38).equals(EPUB_MIMETYPE_NAME) ||
    !bytes.subarray(38, 58).equals(EPUB_MIMETYPE_BYTES)
  ) {
    throw new ImportError('INVALID_CONTENT')
  }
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

export class EpubFormatAdapter implements BookFormatAdapter<'epub'> {
  readonly format = 'epub' as const

  constructor(private readonly store: EpubBookStore) {}

  async probe(source: ImportSource): Promise<ProbeResult<'epub'>> {
    validateSource(source)
    if (path.extname(source.fileName).toLowerCase() !== '.epub') return { matched: false }
    assertEpubHeader(source.header, source.byteLength)
    return { matched: true, format: 'epub' }
  }

  async import(source: ImportSource, context: ImportContext): Promise<ImportedBook<'epub'>> {
    validateSource(source)
    if (path.extname(source.fileName).toLowerCase() !== '.epub') throw new ImportError('UNSUPPORTED_FORMAT')
    if (!path.isAbsolute(context.temporaryDirectory) || !source.readChunks) throw new ImportError('INVALID_REQUEST')
    assertEpubHeader(source.header, source.byteLength)
    checkAbort(context.signal)
    context.reportProgress(0, source.byteLength)

    const rawChunks: Uint8Array[] = []
    let received = 0
    const trackedSource: ImportSource = {
      ...source,
      async *readChunks(signal: AbortSignal) {
        for await (const chunk of source.readChunks!(signal)) {
          rawChunks.push(Buffer.from(chunk))
          received += chunk.byteLength
          context.reportProgress(received, source.byteLength)
          yield chunk
        }
      },
    }

    const files = await readEpubArchive(trackedSource, context.signal)
    checkAbort(context.signal)
    const pkg = parseEpubPackage(files)
    let contentLength = 0
    for (const spineItem of pkg.spine) {
      checkAbort(context.signal)
      const sanitized = sanitizeEpubChapter(files, pkg, spineItem)
      const indexed = indexSanitizedChapter(sanitized)
      contentLength += indexed.visibleText.length
    }

    let handle: FileHandle | undefined
    try {
      handle = await open(path.join(context.temporaryDirectory, 'source.epub'), 'wx')
      for (const chunk of rawChunks) {
        await writeAll(handle, chunk, context.signal)
      }
      await handle.sync()
    } catch (error) {
      checkAbort(context.signal)
      if (error instanceof ImportError) throw error
      throw new ImportError('STORAGE_FAILED', { cause: error })
    } finally {
      if (handle) {
        await handle.close().catch(() => {
          checkAbort(context.signal)
          throw new ImportError('STORAGE_FAILED')
        })
      }
    }

    return Object.freeze({
      format: this.format,
      title: pkg.title,
      author: pkg.author,
      description: pkg.description,
      sourceEncoding: null,
      contentLength,
      initialLocator: Object.freeze(createEpubLocator(spineRootCfi(0), 0)),
      assets: Object.freeze([
        Object.freeze({
          role: 'source' as const,
          relativePath: 'source.epub',
          mimeType: 'application/epub+zip',
        }),
      ]),
    })
  }

  async getNavigation(bookId: string): Promise<readonly Chapter<'epub'>[]> {
    return this.store.getNavigation(bookId)
  }

  async *getSearchDocuments(bookId: string): AsyncIterable<SearchDocument<'epub'>> {
    for (const document of await this.store.getSearchDocuments(bookId)) {
      yield document
    }
  }

  async resolveLocator(bookId: string, locator: EpubLocator): Promise<EpubLocator> {
    return this.store.resolveLocator(bookId, locator)
  }
}
