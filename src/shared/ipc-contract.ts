import type { EncodingPreview, EncodingSwitchResult } from './encoding'
import type { Book, BookContent, ReaderSettings, ReaderSettingsUpdate, Result, SourceEncoding } from './models'
import type { CongReadV1Api } from './ipc'

export const IPC_CHANNELS = {
  listBooks: 'library:list',
  chooseAndImportBook: 'book:choose-and-import',
  readBook: 'book:read',
  previewEncoding: 'book:preview-encoding',
  switchEncoding: 'book:switch-encoding',
  cancelEncoding: 'book:cancel-encoding',
  deleteBook: 'book:delete',
  updateProgress: 'progress:update',
  getSettings: 'settings:get',
  updateSettings: 'settings:update',
  toggleFullscreen: 'window:toggle-fullscreen',
  exitFullscreen: 'window:exit-fullscreen',
  requestFullscreenState: 'window:request-fullscreen-state',
  fullscreenChanged: 'window:fullscreen-changed',
  beforeClose: 'app:before-close',
  closeReady: 'app:close-ready',
} as const

export interface UpdateProgressInput {
  bookId: string
  anchorOffset: number
}

export interface CongReadApi extends CongReadV1Api {
  listBooks(): Promise<Result<Book[]>>
  chooseAndImportBook(): Promise<Result<Book | Result<Book>[] | null>>
  readBook(bookId: string): Promise<Result<BookContent>>
  previewEncoding(bookId: string, encoding: SourceEncoding, limit?: number): Promise<Result<EncodingPreview>>
  switchEncoding(bookId: string, encoding: SourceEncoding, confirmedRevision?: string): Promise<Result<EncodingSwitchResult>>
  cancelEncoding(bookId: string): Promise<Result<void>>
  deleteBook(bookId: string): Promise<Result<true>>
  updateProgress(input: UpdateProgressInput): Promise<Result<Book>>
  getSettings(): Promise<Result<ReaderSettings>>
  updateSettings(settings: ReaderSettingsUpdate): Promise<Result<ReaderSettings>>
  toggleFullscreen(): void
  exitFullscreen(): void
  onFullscreenChanged(callback: (fullscreen: boolean) => void): () => void
  onBeforeClose(callback: () => void): () => void
  confirmClose(): void
}
