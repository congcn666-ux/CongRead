import { createHash, randomUUID } from 'node:crypto'
import { readFile, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import type { Book, BookContent } from '../../shared/models'
import { isSourceEncoding } from '../../shared/models'
import type { RestoreBookRequest } from '../../shared/ipc'
import { MAX_PREVIEW_UNITS, type EncodingPreview, type EncodingSourceState } from '../../shared/encoding'
import { BookFormatAdapterRegistry, EpubBookStore, EpubFormatAdapter, PdfBookStore, PdfFormatAdapter, TxtFormatAdapter } from '../formats'
import type { SqliteCovers } from '../db/covers'
import { CoverStore, type PreparedCover } from './covers/store'
import { AppError } from './errors'
import { ImportError } from './import/errors'
import { digestCanonicalFile, digestTxtSource } from './import/digest'
import { toLegacyImportError } from './import/legacy-errors'
import { openImportSource, type ImportSourceOptions, type OpenedImportSource } from './import/source'
import { IMPORT_DIRECTORY_ID, ImportWorkspace } from './import/workspace'
import { openEncodingSource } from '../formats/txt/encoding-source'
import { checkTxtAbort, readCanonicalTxt, Utf8DecodeMismatch } from '../formats/txt/stream'
import type { BookImportRepositoryContract } from './repository-contracts'
import type { PostImportQueue } from './import/post-processing-queue'

export { decodeText, type DecodedText } from '../formats/txt/decode'

export interface BookImportOptions extends Pick<ImportSourceOptions, 'allowedRoot'> {
  /** Main-generated batch item identity for recovery after a crash. */
  readonly itemId?: string
  /** Read ahead in a batch, but check duplicates only after earlier items have settled. */
  readonly previousItem?: Promise<unknown>
  readonly signal?: AbortSignal
  readonly reportProgress?: (progress: { phase: 'digest' | 'parse'; completedBytes: number; totalBytes: number }) => void
  /** A task coordinator must atomically enter its non-cancellable commit phase here. */
  readonly enterCommit?: () => boolean
}

export interface BookImportServiceOptions {
  readonly epubStore?: EpubBookStore
  readonly pdfStore?: PdfBookStore
  readonly covers?: Pick<SqliteCovers, 'current' | 'replace'>
  readonly prepareEpubCover?: (bytes: Buffer, mediaType: string) => PreparedCover | null
}

async function digestRawSource(
  source: OpenedImportSource,
  signal: AbortSignal,
  onChunk?: (completedBytes: number) => void,
): Promise<string> {
  const hash = createHash('sha256')
  let completed = 0
  for await (const chunk of source.readChunks(signal)) {
    checkTxtAbort(signal)
    hash.update(chunk)
    completed += chunk.byteLength
    onChunk?.(completed)
  }
  return hash.digest('hex')
}

export class BookImportService {
  private readonly booksRoot: string
  get formats() { return this.adapters.listFormats() }

  private readonly adapters: BookFormatAdapterRegistry
  private readonly epubStore: EpubBookStore
  private readonly pdfStore: PdfBookStore
  private readonly coverStore?: CoverStore
  private readonly prepareEpubCover?: (bytes: Buffer, mediaType: string) => PreparedCover | null

  constructor(
    private readonly userDataPath: string,
    private readonly library: BookImportRepositoryContract,
    private readonly postImportQueue?: Pick<PostImportQueue, 'dispatch'>,
    options: BookImportServiceOptions = {},
  ) {
    this.booksRoot = path.join(userDataPath, 'books')
    this.epubStore = options.epubStore ?? new EpubBookStore(userDataPath)
    this.pdfStore = options.pdfStore ?? new PdfBookStore(userDataPath)
    if (options.covers) this.coverStore = new CoverStore(userDataPath, options.covers)
    this.prepareEpubCover = options.prepareEpubCover
    const registered = [
      new TxtFormatAdapter({ read: (id) => this.read(id) }),
      ...(library.importBackend === 'sqlite'
        ? [new EpubFormatAdapter(this.epubStore), new PdfFormatAdapter(this.pdfStore)]
        : []),
    ]
    this.adapters = new BookFormatAdapterRegistry(registered)
  }

  async import(filePath: string, options: BookImportOptions = {}): Promise<Book> {
    const id = options.itemId ?? randomUUID()
    if (!IMPORT_DIRECTORY_ID.test(id)) throw new AppError('INVALID_REQUEST', '导入项标识无效。')
    let workspace: ImportWorkspace | undefined, pendingBook: Book | undefined, recordAttempted = false
    let source: OpenedImportSource | undefined
    try {
      const signal = options.signal ?? new AbortController().signal
      if (!(signal instanceof AbortSignal)) throw new ImportError('INVALID_REQUEST')
      checkTxtAbort(signal)
      source = await openImportSource(filePath, { allowedRoot: options.allowedRoot, formats: this.adapters.listFormats() })
      checkTxtAbort(signal)
      const adapter = this.adapters.get(source.format)
      if (!(await adapter.probe(source)).matched) throw new ImportError('UNSUPPORTED_FORMAT')
      let digestProgress = 0, parseProgress = 0
      const totalBytes = source.byteLength
      let contentHash: string
      let txtDigest: Awaited<ReturnType<typeof digestTxtSource>> | undefined
      if (source.format === 'epub' || source.format === 'pdf') {
        contentHash = await digestRawSource(source, signal, (completedBytes) => {
          digestProgress = Math.max(digestProgress, completedBytes)
          options.reportProgress?.({ phase: 'digest', completedBytes: digestProgress, totalBytes })
        })
      } else {
        txtDigest = await digestTxtSource(source, signal, { onRawChunk: (_chunk, completedBytes) => {
          digestProgress = Math.max(digestProgress, completedBytes)
          options.reportProgress?.({ phase: 'digest', completedBytes: digestProgress, totalBytes })
        } })
        contentHash = txtDigest.contentHash
      }
      if (options.previousItem) {
        await options.previousItem
        checkTxtAbort(signal)
      }
      if (await this.library.findByHash(contentHash)) throw new AppError('DUPLICATE_BOOK', '这本书已经在书架中了。')
      checkTxtAbort(signal)
      workspace = await ImportWorkspace.create(this.userDataPath, id, this.library.importBackend)
      const temporaryDirectory = workspace.temporaryDirectory
      const parsed = await adapter.import(source, { temporaryDirectory,
        signal, reportProgress: (completedBytes) => {
          parseProgress = Math.max(parseProgress, completedBytes)
          options.reportProgress?.({ phase: 'parse', completedBytes: parseProgress, totalBytes })
        } })
      checkTxtAbort(signal)
      await workspace.validateAssets(parsed.assets)
      let book: Book
      if (parsed.format === 'epub' || parsed.format === 'pdf') {
        const assetName = parsed.format === 'epub' ? 'source.epub' : 'source.pdf'
        const storedSource = await openImportSource(path.join(temporaryDirectory, assetName), { allowedRoot: temporaryDirectory, formats: [parsed.format] })
        let producedHash: string
        try { producedHash = await digestRawSource(storedSource, signal) } finally { await storedSource.close() }
        if (producedHash !== contentHash) throw new ImportError('INVALID_CONTENT')
        book = {
          id, format: parsed.format, title: parsed.title, author: parsed.author, description: parsed.description,
          originalFileName: source.fileName, originalPath: source.filePath,
          sourceEncoding: 'utf-8', contentHash, contentLength: parsed.contentLength,
          importedAt: new Date().toISOString(), lastReadAt: null,
          progress: { anchorOffset: 0, percentage: 0, updatedAt: null, locator: parsed.initialLocator },
        }
      } else {
        const produced = await digestCanonicalFile(path.join(temporaryDirectory, 'content.txt'), signal)
        if (!txtDigest || parsed.format !== 'txt' || parsed.contentLength !== txtDigest.contentLength ||
          parsed.sourceEncoding !== txtDigest.sourceEncoding || produced.contentHash !== contentHash ||
          produced.contentLength !== txtDigest.contentLength) throw new ImportError('INVALID_CONTENT')
        book = {
          id, title: parsed.title, originalFileName: source.fileName, originalPath: source.filePath,
          sourceEncoding: parsed.sourceEncoding, contentHash, contentLength: parsed.contentLength,
          importedAt: new Date().toISOString(), lastReadAt: null,
          progress: { anchorOffset: 0, percentage: 0, updatedAt: null },
        }
      }
      await source.assertUnchanged()
      await workspace.validateAssets(parsed.assets)
      await workspace.queuePostProcessing(book)
      await workspace.writeIntent(book)
      checkTxtAbort(signal)
      if (options.enterCommit && !options.enterCommit()) throw new ImportError('CANCELLED')
      pendingBook = book
      recordAttempted = true
      await this.library.add(book)
      await workspace.publish()
      await workspace.complete()
      if (book.format === 'epub' && this.coverStore && this.prepareEpubCover) {
        try {
          const rawCover = await this.epubStore.loadCover(book.id)
          const prepared = rawCover ? this.prepareEpubCover(rawCover.bytes, rawCover.mediaType) : null
          if (prepared) await this.coverStore.replace(book.id, prepared)
        } catch { /* A missing or unsupported embedded cover must not block a valid EPUB book. */ }
      }
      // Scheduling is independent: a missing/failed worker must not roll back a readable book.
      void Promise.resolve().then(() => this.postImportQueue?.dispatch(book)).catch(() => undefined)
      return book
    } catch (error) {
      let canClean = !recordAttempted
      if (recordAttempted && pendingBook) canClean = await this.library.discardImport(pendingBook).catch(() => false)
      if (canClean) await workspace?.cleanup().catch(() => undefined)
      if (error instanceof AppError) throw error
      if (error instanceof ImportError) throw toLegacyImportError(error)
      throw new AppError('STORAGE_FAILED', '无法保存书籍，请检查磁盘空间后重试。', { cause: error })
    } finally {
      await source?.close().catch(() => undefined)
    }
  }

  async encodingSource(bookId: string): Promise<EncodingSourceState> {
    const source = await openEncodingSource(this.userDataPath, await this.library.get(bookId))
    if (typeof source === 'string') return source
    await source.close()
    return 'available'
  }

  async previewEncoding(bookId: string, encoding: unknown, limit: unknown = 2048): Promise<EncodingPreview> {
    if (!isSourceEncoding(encoding) || typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > MAX_PREVIEW_UNITS) {
      throw new AppError('INVALID_REQUEST', '请选择支持的编码和有效的预览长度。')
    }
    const source = await openEncodingSource(this.userDataPath, await this.library.get(bookId))
    if (typeof source === 'string') return { state: source }
    let text = ''
    try {
      for await (const chunk of readCanonicalTxt(source, encoding, new AbortController().signal)) {
        text += chunk.slice(0, limit + 1 - text.length)
        if (text.length > limit) break
      }
      const truncated = text.length > limit
      const end = truncated && /[\uDC00-\uDFFF]/.test(text[limit]) ? limit - 1 : limit
      return { state: 'available', encoding, text: text.slice(0, end), truncated }
    } catch (error) {
      if (error instanceof Utf8DecodeMismatch || (error instanceof ImportError && error.code === 'DECODE_FAILED')) {
        throw new AppError('DECODE_FAILED', '该编码无法解码预览内容，请尝试其他编码。')
      }
      throw error
    } finally { await source.close() }
  }

  async read(bookId: string): Promise<BookContent> {
    const book = await this.library.get(bookId)
    try {
      if (book.format === 'epub') {
        const epub = await this.epubStore.loadRenderPayload(book.id)
        return { book, text: '', epub }
      }
      if (book.format === 'pdf') {
        const bytes = await this.pdfStore.readPdfBytes(book.id)
        return { book, text: '', pdf: { bytes } }
      }
      const text = await readFile(path.join(this.booksRoot, book.id, 'content.txt'), 'utf8')
      if (this.library.importBackend === 'sqlite') {
        const latest = await this.library.get(bookId)
        if (latest.contentHash !== book.contentHash || latest.sourceEncoding !== book.sourceEncoding) {
          throw new AppError('CANCELLED', '阅读期间编码已切换，请重新打开。')
        }
      }
      return { book, text }
    } catch (error) {
      if (error instanceof AppError) throw error
      if (error instanceof ImportError && (
        error.code === 'DRM_NOT_SUPPORTED' ||
        error.code === 'INVALID_CONTENT' ||
        error.code === 'UNSUPPORTED_FORMAT' ||
        error.code === 'CONTENT_TOO_LARGE' ||
        error.code === 'EMPTY_FILE'
      )) {
        throw toLegacyImportError(error)
      }
      throw new AppError('STORAGE_FAILED', '书籍内容已丢失或损坏，无法打开。', { cause: error })
    }
  }

  async delete(bookId: string): Promise<true | RestoreBookRequest> {
    this.epubStore.evict(bookId)
    if (this.library.importBackend === 'sqlite') {
      if (!this.library.moveToTrash) throw new AppError('STORAGE_FAILED', '无法移入回收站。')
      return this.library.moveToTrash(bookId)
    }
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
    return true
  }
}
