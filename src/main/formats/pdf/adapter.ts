import { open, type FileHandle } from 'node:fs/promises'
import path from 'node:path'
import { createPdfLocator, isPdfLocator, LocatorValidationError, type PdfLocator } from '../../../shared/locator'
import { MAX_BOOK_BYTES } from '../../../shared/models'
import { assertPdfHeader } from '../../../shared/pdf/inspection'
import { ImportError } from '../../services/import/errors'
import type {
  BookFormatAdapter,
  Chapter,
  ImportContext,
  ImportSource,
  ImportedBook,
  ProbeResult,
  SearchDocument,
} from '../contracts'
import { probePdf, toPdfImportError } from './probe'
import type { PdfBookStore } from './store'

function checkAbort(signal: AbortSignal): void {
  if (signal.aborted) throw new ImportError('CANCELLED')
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

export class PdfFormatAdapter implements BookFormatAdapter<'pdf'> {
  readonly format = 'pdf' as const

  constructor(private readonly store: PdfBookStore) {}

  async probe(source: ImportSource): Promise<ProbeResult<'pdf'>> {
    return probePdf(source)
  }

  async import(source: ImportSource, context: ImportContext): Promise<ImportedBook<'pdf'>> {
    const probed = probePdf(source)
    if (!probed.matched) throw new ImportError('UNSUPPORTED_FORMAT')
    if (!path.isAbsolute(context.temporaryDirectory) || !source.readChunks) {
      throw new ImportError('INVALID_REQUEST')
    }
    checkAbort(context.signal)
    context.reportProgress(0, source.byteLength)

    let handle: FileHandle | undefined
    let received = 0
    const prefixChunks: Uint8Array[] = []
    let prefixLength = 0
    try {
      handle = await open(path.join(context.temporaryDirectory, 'source.pdf'), 'wx')
      for await (const chunk of source.readChunks(context.signal)) {
        checkAbort(context.signal)
        if (prefixLength < 32) {
          const take = Math.min(32 - prefixLength, chunk.byteLength)
          prefixChunks.push(Buffer.from(chunk.subarray(0, take)))
          prefixLength += take
        }
        received += chunk.byteLength
        if (received > MAX_BOOK_BYTES) throw new ImportError('CONTENT_TOO_LARGE')
        await writeAll(handle, chunk, context.signal)
        context.reportProgress(received, source.byteLength)
      }
      checkAbort(context.signal)
      if (received === 0) throw new ImportError('EMPTY_FILE')
      if (received !== source.byteLength) throw new ImportError('INVALID_CONTENT')
      const prefix = Buffer.concat(prefixChunks)
      try {
        assertPdfHeader(prefix, received)
      } catch (error) {
        throw toPdfImportError(error)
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
      title: source.fileName.replace(/\.pdf$/i, '').trim() || '未命名书籍',
      author: null,
      description: null,
      sourceEncoding: null,
      contentLength: received,
      initialLocator: Object.freeze(createPdfLocator(0)),
      assets: Object.freeze([
        Object.freeze({
          role: 'source' as const,
          relativePath: 'source.pdf',
          mimeType: 'application/pdf',
        }),
      ]),
    })
  }

  async getNavigation(bookId: string): Promise<readonly Chapter<'pdf'>[]> {
    // Outline extraction runs inside the sandboxed Renderer PDF.js worker; verify stored file access here.
    await this.store.readPdfBytes(bookId)
    return Object.freeze([])
  }

  async *getSearchDocuments(bookId: string): AsyncIterable<SearchDocument<'pdf'>> {
    await this.store.readPdfBytes(bookId)
  }

  async resolveLocator(bookId: string, locator: PdfLocator): Promise<PdfLocator> {
    await this.store.readPdfBytes(bookId)
    if (!isPdfLocator(locator)) throw new LocatorValidationError('Invalid PDF locator')
    return Object.freeze(createPdfLocator(
      locator.pageIndex,
      { ...(locator.x === undefined ? {} : { x: locator.x }), ...(locator.y === undefined ? {} : { y: locator.y }) },
      locator.quote === undefined ? undefined : Object.freeze({ ...locator.quote }),
    ))
  }
}
