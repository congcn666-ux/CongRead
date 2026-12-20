import type { EncodingPreview, EncodingSwitchResult } from './encoding'
import type { Locator } from './locator'
import type { Book, BookContent, ReaderSettings, ReaderSettingsUpdate, Result, SourceEncoding } from './models'
import type { BookPreferencesOverride } from './reader-preferences'
import type { CongReadV1Api, RestoreBookRequest } from './ipc'

export const IPC_CHANNELS = {
  listBooks: 'library:list',
  chooseAndImportBook: 'book:choose-and-import',
  batchProgress: 'book:batch-progress',
  batchReport: 'book:batch-report',
  cancelBatch: 'book:cancel-batch',
  readBook: 'book:read',
  previewEncoding: 'book:preview-encoding',
  switchEncoding: 'book:switch-encoding',
  cancelEncoding: 'book:cancel-encoding',
  deleteBook: 'book:delete',
  updateProgress: 'progress:update',
  getSettings: 'settings:get',
  updateSettings: 'settings:update',
  getBookPreferences: 'settings:get-book',
  updateBookPreferences: 'settings:update-book',
  toggleFullscreen: 'window:toggle-fullscreen',
  exitFullscreen: 'window:exit-fullscreen',
  requestFullscreenState: 'window:request-fullscreen-state',
  fullscreenChanged: 'window:fullscreen-changed',
  beforeClose: 'app:before-close',
  closeReady: 'app:close-ready',
  powerStateChanged: 'app:power-state-changed',
} as const

export interface UpdateProgressInput {
  bookId: string
  anchorOffset: number
  locator?: Locator
  percentage?: number
}

export interface BatchProgress {
  id: string
  total: number | null
  item?: { index: number; name: string; code: string | null }
}

export interface CongReadApi extends CongReadV1Api {
  listBooks(): Promise<Result<Book[]>>
  chooseAndImportBook(source?: 'folder' | 'drop' | 'sample' | { retryBatchId: string }): Promise<Result<Book | (Result<Book> & { batchId: string; name: string })[] | null>>
  onFileDrop(listener: (count: number) => void): () => void
  onBatchProgress(listener: (progress: BatchProgress) => void): () => void
  batchReport(id: string, action: 'copy' | 'save'): Promise<Result<boolean>>
  cancelBatch(id: string): Promise<Result<boolean>>
  readBook(bookId: string): Promise<Result<BookContent>>
  previewEncoding(bookId: string, encoding: SourceEncoding, limit?: number): Promise<Result<EncodingPreview>>
  switchEncoding(bookId: string, encoding: SourceEncoding, confirmedRevision?: string): Promise<Result<EncodingSwitchResult>>
  cancelEncoding(bookId: string): Promise<Result<void>>
  deleteBook(bookId: string): Promise<Result<true | RestoreBookRequest>>
  updateProgress(input: UpdateProgressInput): Promise<Result<Book>>
  getSettings(): Promise<Result<ReaderSettings>>
  updateSettings(settings: ReaderSettingsUpdate): Promise<Result<ReaderSettings>>
  getBookPreferences(bookId: string): Promise<Result<BookPreferencesOverride | null>>
  updateBookPreferences(bookId: string, override: BookPreferencesOverride | null): Promise<Result<BookPreferencesOverride | null>>
  toggleFullscreen(): void
  exitFullscreen(): void
  onFullscreenChanged(callback: (fullscreen: boolean) => void): () => void
  onBeforeClose(callback: () => void): () => void
  onPowerStateChanged(callback: (state: 'suspend' | 'resume') => void): () => void
  confirmClose(): void
}
