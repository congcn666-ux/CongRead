import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { MAX_BOOK_BYTES } from '../../../shared/models'
import { assertPdfHeader } from '../../../shared/pdf/inspection'
import { ImportError } from '../../services/import/errors'
import { inspectImportPath, normalizeImportPath, sourceError } from '../../services/import/source'
import { IMPORT_DIRECTORY_ID } from '../../services/import/workspace'
import { toPdfImportError } from './probe'

/** Controlled Main-only store for persisted internal PDF copies (`books/<id>/source.pdf`). */
export class PdfBookStore {
  constructor(private readonly userDataPath: string) {}

  async readPdfBytes(bookId: string): Promise<Uint8Array> {
    if (!IMPORT_DIRECTORY_ID.test(bookId)) throw new ImportError('INVALID_REQUEST')
    const booksRoot = path.join(normalizeImportPath(this.userDataPath), 'books')
    const bookDir = path.join(booksRoot, bookId)
    const filePath = path.join(bookDir, 'source.pdf')
    let stats
    try {
      await inspectImportPath(bookDir, 'directory')
      stats = (await inspectImportPath(filePath, 'file')).stats
    } catch (error) {
      throw sourceError(error)
    }
    if (!Number.isSafeInteger(stats.size) || stats.size <= 0) throw new ImportError('EMPTY_FILE')
    if (stats.size > MAX_BOOK_BYTES) throw new ImportError('CONTENT_TOO_LARGE')

    let raw: Buffer
    try {
      raw = await readFile(filePath)
    } catch (error) {
      throw sourceError(error)
    }
    if (raw.byteLength !== stats.size) throw new ImportError('FILE_NOT_READABLE')
    const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
    try {
      assertPdfHeader(bytes, bytes.byteLength)
    } catch (error) {
      throw toPdfImportError(error)
    }
    return bytes
  }
}
