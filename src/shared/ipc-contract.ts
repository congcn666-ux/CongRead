import type { Book, BookContent, ReaderSettings, Result } from './models'

export const IPC_CHANNELS = {
  listBooks: 'library:list',
  chooseAndImportBook: 'book:choose-and-import',
  readBook: 'book:read',
  deleteBook: 'book:delete',
  updateProgress: 'progress:update',
  getSettings: 'settings:get',
  updateSettings: 'settings:update',
  beforeClose: 'app:before-close',
  closeReady: 'app:close-ready',
} as const

export interface UpdateProgressInput {
  bookId: string
  anchorOffset: number
}

export interface CongReadApi {
  listBooks(): Promise<Result<Book[]>>
  chooseAndImportBook(): Promise<Result<Book | null>>
  readBook(bookId: string): Promise<Result<BookContent>>
  deleteBook(bookId: string): Promise<Result<true>>
  updateProgress(input: UpdateProgressInput): Promise<Result<Book>>
  getSettings(): Promise<Result<ReaderSettings>>
  updateSettings(settings: ReaderSettings): Promise<Result<ReaderSettings>>
  onBeforeClose(callback: () => void): () => void
  confirmClose(): void
}
