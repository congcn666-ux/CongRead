import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import type { Book, BookContent } from '../../shared/models'
import { BookFormatAdapterRegistry, TxtFormatAdapter } from '../formats'
import { AppError } from './errors'
import { ImportError } from './import/errors'
import { toLegacyImportError } from './import/legacy-errors'
import { openImportSource, type ImportSourceOptions, type OpenedImportSource } from './import/source'
import type { BookImportRepositoryContract } from './repository-contracts'

export { decodeText, type DecodedText } from '../formats/txt/decode'

export class BookImportService {
  private readonly booksRoot: string
  private readonly adapters: BookFormatAdapterRegistry

  constructor(
    private readonly userDataPath: string,
    private readonly library: BookImportRepositoryContract,
  ) {
    this.booksRoot = path.join(userDataPath, 'books')
    this.adapters = new BookFormatAdapterRegistry([new TxtFormatAdapter({ read: (id) => this.read(id) })])
  }

  async import(filePath: string, options: Pick<ImportSourceOptions, 'allowedRoot'> = {}): Promise<Book> {
    const id = randomUUID()
    const bookDirectory = path.join(this.booksRoot, id)
    const temporaryDirectory = `${bookDirectory}.tmp`
    let temporaryCreated = false, bookRenamed = false
    let source: OpenedImportSource | undefined
    try {
      source = await openImportSource(filePath, { ...options, formats: this.adapters.listFormats() })
      const adapter = this.adapters.get('txt')
      if (!(await adapter.probe(source)).matched) throw new ImportError('UNSUPPORTED_FORMAT')
      await mkdir(this.booksRoot, { recursive: true })
      await mkdir(temporaryDirectory, { recursive: false })
      temporaryCreated = true
      const parsed = await adapter.import(source, { temporaryDirectory,
        signal: new AbortController().signal, reportProgress: () => undefined })
      const text = await readFile(path.join(temporaryDirectory, 'content.txt'), 'utf8')
      if (parsed.format !== 'txt' || parsed.contentLength !== text.length ||
        (parsed.sourceEncoding !== 'utf-8' && parsed.sourceEncoding !== 'gb18030')) throw new ImportError('INVALID_CONTENT')
      const contentHash = createHash('sha256').update(text, 'utf8').digest('hex')
      if (await this.library.findByHash(contentHash)) throw new AppError('DUPLICATE_BOOK', '这本书已经在书架中了。')
      const book: Book = {
        id, title: parsed.title, originalFileName: source.fileName, originalPath: source.filePath,
        sourceEncoding: parsed.sourceEncoding, contentHash, contentLength: parsed.contentLength,
        importedAt: new Date().toISOString(), lastReadAt: null,
        progress: { anchorOffset: 0, percentage: 0, updatedAt: null },
      }
      await source.assertUnchanged()
      await rename(temporaryDirectory, bookDirectory)
      bookRenamed = true
      await this.library.add(book)
      return book
    } catch (error) {
      if (temporaryCreated && !bookRenamed) await rm(temporaryDirectory, { recursive: true, force: true }).catch(() => undefined)
      if (bookRenamed) await rm(bookDirectory, { recursive: true, force: true }).catch(() => undefined)
      if (error instanceof AppError) throw error
      if (error instanceof ImportError) throw toLegacyImportError(error)
      throw new AppError('STORAGE_FAILED', '无法保存书籍，请检查磁盘空间后重试。', { cause: error })
    } finally {
      await source?.close().catch(() => undefined)
    }
  }

  async read(bookId: string): Promise<BookContent> {
    const book = await this.library.get(bookId)
    try {
      const text = await readFile(path.join(this.booksRoot, book.id, 'content.txt'), 'utf8')
      return { book, text }
    } catch (error) {
      throw new AppError('STORAGE_FAILED', '书籍内容已丢失或损坏，无法打开。', { cause: error })
    }
  }

  async delete(bookId: string): Promise<void> {
    const book = await this.library.get(bookId)
    const bookDirectory = path.join(this.booksRoot, book.id)
    const trashDirectory = path.join(this.booksRoot, `.deleted-${book.id}`)
    let moved = false
    try {
      await rename(bookDirectory, trashDirectory)
      moved = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new AppError('STORAGE_FAILED', '无法删除书籍副本，请稍后重试。', { cause: error })
      }
    }

    try {
      await this.library.remove(bookId)
    } catch (error) {
      if (moved) await rename(trashDirectory, bookDirectory).catch(() => undefined)
      throw error
    }
    await rm(trashDirectory, { recursive: true, force: true }).catch(() => undefined)
  }
}
