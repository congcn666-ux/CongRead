import type { Locator } from '../../shared/locator'
import type { Book, ReaderSettings, ReaderSettingsUpdate } from '../../shared/models'
import type { BookPreferencesOverride } from '../../shared/reader-preferences'
import type { BookMetadata, BookMetadataSnapshot, ShelfBook, Tag, TrashBook } from '../../shared/domain'
import type { DeleteTagRequest, OrganizeRequest, PageRequest, PageResponse, RestoreBookRequest, SaveTagRequest } from '../../shared/ipc'
import type { SearchFactSnapshot } from './search/query-book'
import type { IndexFactSnapshot } from './search/index-facts'
import type { SqliteAnnotationsRepository } from '../db/annotations-repository'
import type { SqliteReadingSessions } from '../db/reading-sessions'
import type { SqliteCovers } from '../db/covers'
import type { SqliteImportJobs } from '../db/import-jobs'

export interface LibraryRepositoryContract {
  readonly importBackend: 'legacy-json' | 'sqlite'
  list(): Promise<Book[]>
  get(bookId: string): Promise<Book>
  /** Small current facts, including soft-deleted books; never a cached inference or original path. */
  getSearchSnapshot(bookId: string): Promise<SearchFactSnapshot>
  /** Main-only synchronous committed facts, for the final index publication gate. Never writes. */
  getIndexFactSnapshot(bookId: string): IndexFactSnapshot
  /** Main-only bounded keyset enumeration, including soft-deleted and unsupported formats. */
  listIndexBookIds(afterId: string | null, limit: number): Promise<readonly string[]>
  /** Startup recovery must also protect records hidden by soft deletion. */
  getForImportRecovery(bookId: string): Promise<Book>
  findByHash(contentHash: string): Promise<Book | null>
  add(book: Book): Promise<Book>
  /** Atomically discard only this untouched import; true also means the record is already absent. */
  discardImport(book: Book): Promise<boolean>
  moveToTrash?(bookId: string): Promise<RestoreBookRequest>
  remove(bookId: string): Promise<Book>
  restore(book: Book): Promise<void>
  updateProgress(bookId: string, anchorOffset: number, locator?: Locator, percentage?: number): Promise<Book>
}

export type BookImportRepositoryContract = Pick<
  LibraryRepositoryContract,
  'get' | 'getForImportRecovery' | 'findByHash' | 'add' | 'moveToTrash' | 'remove' | 'discardImport' | 'importBackend'
>

export interface SettingsRepositoryContract {
  get(): Promise<ReaderSettings>
  update(settings: ReaderSettingsUpdate): Promise<ReaderSettings>
  getBookPreferences?(bookId: string): Promise<BookPreferencesOverride | null>
  updateBookPreferences?(bookId: string, patch: BookPreferencesOverride | null): Promise<BookPreferencesOverride | null>
}

export interface LibraryOrganizationRepositoryContract {
  shelfPage(request: PageRequest): PageResponse<ShelfBook>
  trashPage(request: PageRequest): PageResponse<TrashBook>
  restoreBook(request: RestoreBookRequest, committed?: (bookId: string) => void): RestoreBookRequest
  tagPage(request: PageRequest): PageResponse<Tag>
  organize(request: OrganizeRequest, committed?: (bookId: string) => void): OrganizeRequest
  saveTag(request: SaveTagRequest, committed?: (bookId: string) => void): Tag
  deleteTag(request: DeleteTagRequest, committed?: (bookId: string) => void): { deleted: boolean }
}

export interface RepositoryContext {
  readonly prepareRestore?: (source: string, options: Omit<import('./backup/snapshot-collector').BackupStagingOptions, 'connection'>) =>
    ReturnType<typeof import('./backup/restore-session').prepareRestoreSession>
  readonly saveBackup?: (profile: string, target: string, version: string, check: () => void,
    options?: Pick<import('./backup/snapshot-collector').BackupStagingOptions, 'signal' | 'onProgress'> & { beforePublish: () => void }) => Promise<void>
  readonly books?: {
    metadata(bookId: string): BookMetadataSnapshot
    setMetadata(bookId: string, metadata: BookMetadata | null): BookMetadataSnapshot
    exists?(bookId: string): boolean
    getTrashPurgeTarget?(bookId: string, expectedDeletedAt: string): { bookId: string; deletedAt: string; coverFiles: string[] }
    purgeTrashed?(bookId: string, expectedDeletedAt: string): { bookId: string; deletedAt: string }
  }
  readonly covers?: SqliteCovers
  readonly importJobs?: SqliteImportJobs
  readonly readingSessions?: Pick<SqliteReadingSessions, 'save' | 'summary' | 'clear'>
  readonly annotations?: Pick<SqliteAnnotationsRepository, 'create' | 'list' | 'deleteBookmark' | 'listMarks' | 'update' | 'deleteMark'>
    & Partial<Pick<SqliteAnnotationsRepository, 'exportBook'>>
  readonly library: LibraryRepositoryContract
  readonly libraryOrganization?: LibraryOrganizationRepositoryContract
  readonly settings: SettingsRepositoryContract
  close(): void
}
