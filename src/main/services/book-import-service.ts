import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import type { Book, BookContent } from '../../shared/models'
import { MAX_BOOK_BYTES } from '../../shared/models'
import { BookFormatAdapterRegistry, MAX_IMPORT_HEADER_BYTES, TxtFormatAdapter } from '../formats'
import { AppError } from './errors'
import { ImportError } from './import/errors'
import { toLegacyImportError } from './import/legacy-errors'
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

  async import(filePath: string): Promise<Book> {
    if (path.extname(filePath).toLowerCase() !== '.txt') {
      throw new AppError('UNSUPPORTED_FILE', '目前仅支持导入 TXT 文件。')
    }

    let fileStats
    try {
      fileStats = await stat(filePath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new AppError('FILE_NOT_FOUND', '找不到所选文件，它可能已被移动或删除。', { cause: error })
      }
      throw new AppError('FILE_NOT_READABLE', '无法读取所选文件，请检查访问权限。', { cause: error })
    }

    if (!fileStats.isFile()) throw new AppError('FILE_NOT_READABLE', '请选择一个可读取的 TXT 文件。')
    if (fileStats.size === 0) throw new AppError('EMPTY_FILE', '不能导入空文件。')
    if (fileStats.size > MAX_BOOK_BYTES) {
      throw new AppError('FILE_TOO_LARGE', '文件超过 20 MB，暂时无法导入。')
    }

    const id = randomUUID()
    const bookDirectory = path.join(this.booksRoot, id)
    const temporaryDirectory = `${bookDirectory}.tmp`
    let temporaryCreated = false, bookRenamed = false
    try {
      const header = Buffer.alloc(Math.min(fileStats.size, MAX_IMPORT_HEADER_BYTES))
      const handle = await open(filePath, 'r').catch((error: unknown) => {
        throw new ImportError('FILE_NOT_READABLE', { cause: error })
      })
      let headerLength: number
      try { headerLength = (await handle.read(header, 0, header.length, 0)).bytesRead } catch (error) {
        throw new ImportError('FILE_NOT_READABLE', { cause: error })
      } finally { await handle.close() }
      const source = { filePath: path.resolve(filePath), fileName: path.basename(filePath),
        byteLength: fileStats.size, header: header.subarray(0, headerLength) }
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
        id, title: parsed.title, originalFileName: path.basename(filePath), originalPath: path.resolve(filePath),
        sourceEncoding: parsed.sourceEncoding, contentHash, contentLength: parsed.contentLength,
        importedAt: new Date().toISOString(), lastReadAt: null,
        progress: { anchorOffset: 0, percentage: 0, updatedAt: null },
      }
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
