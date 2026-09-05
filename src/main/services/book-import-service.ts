import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import iconv from 'iconv-lite'
import type { Book, BookContent, SourceEncoding } from '../../shared/models'
import { MAX_BOOK_BYTES } from '../../shared/models'
import { normalizeNewlines, titleFromFileName } from '../../shared/text'
import { AppError } from './errors'
import type { BookImportRepositoryContract } from './repository-contracts'

export interface DecodedText {
  text: string
  encoding: SourceEncoding
}

function isProbablyText(text: string): boolean {
  if (text.includes('\u0000')) return false
  let controls = 0
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]
    const code = character.charCodeAt(0)
    if (code < 32 && character !== '\n' && character !== '\r' && character !== '\t') controls += 1
  }
  return controls / Math.max(1, text.length) < 0.01
}

export function decodeText(buffer: Buffer): DecodedText {
  let utf8Text: string | null = null
  try {
    utf8Text = new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch {
    // Continue with GB18030 detection.
  }

  if (utf8Text !== null) {
    const withoutBom = utf8Text.replace(/^\uFEFF/, '')
    if (!isProbablyText(withoutBom)) throw new AppError('DECODE_FAILED', '文件看起来不是可阅读的纯文本。')
    return { text: normalizeNewlines(withoutBom), encoding: 'utf-8' }
  }

  const gbText = iconv.decode(buffer, 'gb18030')
  const roundTrip = iconv.encode(gbText, 'gb18030')
  if (!roundTrip.equals(buffer) || gbText.includes('\uFFFD') || !isProbablyText(gbText)) {
    throw new AppError('DECODE_FAILED', '无法识别文本编码，请使用 UTF-8 或 GB18030 文件。')
  }
  return { text: normalizeNewlines(gbText), encoding: 'gb18030' }
}

export class BookImportService {
  private readonly booksRoot: string

  constructor(
    private readonly userDataPath: string,
    private readonly library: BookImportRepositoryContract,
  ) {
    this.booksRoot = path.join(userDataPath, 'books')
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

    let source: Buffer
    try {
      source = await readFile(filePath)
    } catch (error) {
      throw new AppError('FILE_NOT_READABLE', '无法读取所选文件，请检查访问权限。', { cause: error })
    }

    const decoded = decodeText(source)
    if (!decoded.text.trim()) throw new AppError('EMPTY_FILE', '文件中没有可阅读的内容。')

    const contentHash = createHash('sha256').update(decoded.text, 'utf8').digest('hex')
    if (await this.library.findByHash(contentHash)) {
      throw new AppError('DUPLICATE_BOOK', '这本书已经在书架中了。')
    }

    const id = randomUUID()
    const now = new Date().toISOString()
    const book: Book = {
      id,
      title: titleFromFileName(path.basename(filePath)),
      originalFileName: path.basename(filePath),
      originalPath: path.resolve(filePath),
      sourceEncoding: decoded.encoding,
      contentHash,
      contentLength: decoded.text.length,
      importedAt: now,
      lastReadAt: null,
      progress: { anchorOffset: 0, percentage: 0, updatedAt: null },
    }

    const bookDirectory = path.join(this.booksRoot, id)
    const temporaryDirectory = `${bookDirectory}.tmp`
    try {
      await mkdir(this.booksRoot, { recursive: true })
      await mkdir(temporaryDirectory, { recursive: false })
      await writeFile(path.join(temporaryDirectory, 'content.txt'), decoded.text, 'utf8')
      await rename(temporaryDirectory, bookDirectory)
      await this.library.add(book)
      return book
    } catch (error) {
      await rm(temporaryDirectory, { recursive: true, force: true }).catch(() => undefined)
      await rm(bookDirectory, { recursive: true, force: true }).catch(() => undefined)
      if (error instanceof AppError) throw error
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
