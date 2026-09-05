import type { Book, ReaderSettings } from '../../shared/models'

export interface LibraryRepositoryContract {
  list(): Promise<Book[]>
  get(bookId: string): Promise<Book>
  findByHash(contentHash: string): Promise<Book | null>
  add(book: Book): Promise<Book>
  remove(bookId: string): Promise<Book>
  restore(book: Book): Promise<void>
  updateProgress(bookId: string, anchorOffset: number): Promise<Book>
}

export type BookImportRepositoryContract = Pick<
  LibraryRepositoryContract,
  'get' | 'findByHash' | 'add' | 'remove'
>

export interface SettingsRepositoryContract {
  get(): Promise<ReaderSettings>
  update(settings: ReaderSettings): Promise<ReaderSettings>
}

export interface RepositoryContext {
  readonly library: LibraryRepositoryContract
  readonly settings: SettingsRepositoryContract
  close(): void
}
