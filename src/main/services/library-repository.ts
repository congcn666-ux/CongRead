import path from 'node:path'
import type { Book, LibraryData } from '../../shared/models'
import {
  LIBRARY_SCHEMA_VERSION,
  calculatePercentage,
  parseLibraryData,
  sortBooksByRecent,
} from '../../shared/models'
import { AppError } from './errors'
import { readJsonFile, writeJsonAtomically } from './atomic-json'
import type { LibraryRepositoryContract } from './repository-contracts'
import { matchesPendingImport } from './import/ownership'
import type { SearchFactSnapshot } from './search/query-book'
import { readLegacyIndexBookIds, readLegacyIndexFactSnapshot, type IndexFactSnapshot } from './search/index-facts'

export class LibraryRepository implements LibraryRepositoryContract {
  readonly importBackend = 'legacy-json' as const
  private readonly filePath: string
  private queue: Promise<unknown> = Promise.resolve()

  constructor(private readonly userDataPath: string) {
    this.filePath = path.join(userDataPath, 'library.json')
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation, operation)
    this.queue = result.then(() => undefined, () => undefined)
    return result
  }

  private async load(): Promise<LibraryData> {
    const raw = await readJsonFile(this.filePath)
    if (raw === null) return { schemaVersion: LIBRARY_SCHEMA_VERSION, books: [] }
    const parsed = parseLibraryData(raw)
    if (!parsed) throw new AppError('STORAGE_FAILED', '书架数据已损坏，暂时无法读取。')
    return parsed
  }

  private async save(data: LibraryData): Promise<void> {
    await writeJsonAtomically(this.filePath, data)
  }

  list(): Promise<Book[]> {
    return this.enqueue(async () => sortBooksByRecent((await this.load()).books))
  }

  get(bookId: string): Promise<Book> {
    return this.enqueue(async () => {
      const book = (await this.load()).books.find((candidate) => candidate.id === bookId)
      if (!book) throw new AppError('BOOK_NOT_FOUND', '这本书已不在书架中。')
      return book
    })
  }

  getForImportRecovery(bookId: string): Promise<Book> { return this.get(bookId) }
  getIndexFactSnapshot(bookId: string): IndexFactSnapshot { return readLegacyIndexFactSnapshot(this.userDataPath, bookId) }
  async listIndexBookIds(afterId: string | null, limit: number): Promise<readonly string[]> {
    return readLegacyIndexBookIds(this.userDataPath, afterId, limit)
  }

  async getSearchSnapshot(bookId: string): Promise<SearchFactSnapshot> {
    const book = await this.get(bookId)
    const status = book.progress.percentage >= 100 ? 'finished'
      : book.progress.anchorOffset > 0 || book.lastReadAt !== null ? 'reading' : 'unread'
    return Object.freeze({ contentLength: book.contentLength, book: Object.freeze({ id: book.id, contentHash: book.contentHash,
      format: 'txt', status, deletedAt: null, tagIds: Object.freeze([]) }) })
  }

  findByHash(contentHash: string): Promise<Book | null> {
    return this.enqueue(async () =>
      (await this.load()).books.find((book) => book.contentHash === contentHash) ?? null,
    )
  }

  add(book: Book): Promise<Book> {
    return this.enqueue(async () => {
      const library = await this.load()
      if (library.books.some((candidate) => candidate.contentHash === book.contentHash)) {
        throw new AppError('DUPLICATE_BOOK', '这本书已经在书架中了。')
      }
      library.books.push(book)
      await this.save(library)
      return book
    })
  }

  remove(bookId: string): Promise<Book> {
    return this.enqueue(async () => {
      const library = await this.load()
      const index = library.books.findIndex((book) => book.id === bookId)
      if (index < 0) throw new AppError('BOOK_NOT_FOUND', '这本书已不在书架中。')
      const [book] = library.books.splice(index, 1)
      await this.save(library)
      return book
    })
  }

  discardImport(book: Book): Promise<boolean> {
    return this.enqueue(async () => {
      const library = await this.load(), index = library.books.findIndex((candidate) => candidate.id === book.id)
      if (index < 0) return true
      if (!matchesPendingImport(library.books[index]!, book)) return false
      library.books.splice(index, 1)
      await this.save(library)
      return true
    })
  }

  restore(book: Book): Promise<void> {
    return this.enqueue(async () => {
      const library = await this.load()
      if (!library.books.some((candidate) => candidate.id === book.id)) {
        library.books.push(book)
        await this.save(library)
      }
    })
  }

  updateProgress(bookId: string, anchorOffset: number): Promise<Book> {
    return this.enqueue(async () => {
      const library = await this.load()
      const book = library.books.find((candidate) => candidate.id === bookId)
      if (!book) throw new AppError('BOOK_NOT_FOUND', '这本书已不在书架中。')
      const safeOffset = Math.min(book.contentLength, Math.max(0, Math.round(anchorOffset)))
      const now = new Date().toISOString()
      book.progress = {
        anchorOffset: safeOffset,
        percentage: calculatePercentage(safeOffset, book.contentLength),
        updatedAt: now,
      }
      book.lastReadAt = now
      await this.save(library)
      return book
    })
  }
}
