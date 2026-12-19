import type { BookMetadata, BookMetadataSnapshot, BookRecord, BookStatus, ShelfBook, Tag, TaskSnapshot, TaskState, TrashBook } from '../domain'
import type { Locator } from '../locator'
import type { IpcErrorCode, IpcResult } from './result'
import type { SearchIndexStatus, SearchPage, SearchQueryInput } from '../search'
import type { UpdateCheckResult, UpdatePromptSnapshot, UpdateSettings } from '../updates'

export interface PageRequest {
  cursor: string | null
  pageSize: number
}

export interface PageResponse<T> {
  items: T[]
  nextCursor: string | null
}

export interface LibraryListRequest extends PageRequest {
  includeDeleted: boolean
}

export interface ImageMetadata {
  mimeType: 'image/jpeg' | 'image/png' | 'image/webp'
  width: number
  height: number
  byteLength: number
  altText: string | null
}

export interface LibraryBookSummary {
  book: BookRecord
  cover: ImageMetadata | null
}

export type LibraryListResponse = IpcResult<PageResponse<LibraryBookSummary>>

export interface LibraryImportRequest {
  source: 'file-dialog' | 'drop'
  filePaths: string[]
}

export type LibraryImportResponse = IpcResult<{ acceptedTaskId: string | null }>

export type ShelfPageResponse = IpcResult<PageResponse<ShelfBook>>
export type TrashPageResponse = IpcResult<PageResponse<TrashBook>>
export type TagPageResponse = IpcResult<PageResponse<Tag>>

export interface RestoreBookRequest {
  bookId: string
  deletedAt: string
}

export type RestoreBookResponse = IpcResult<RestoreBookRequest>

export interface PurgeBookRequest extends RestoreBookRequest {
  confirmed: true
}

export type PurgeBookResponse = IpcResult<RestoreBookRequest>

export interface EmptyTrashRequest {
  confirmed: true
}

export interface EmptyTrashFailure {
  bookId: string
  title: string
  code: IpcErrorCode
  message: string
}

export interface EmptyTrashStatus {
  taskId: string
  state: TaskState
  total: number
  processed: number
  succeeded: number
  failed: number
  cancelled: number
  failures: EmptyTrashFailure[]
}

export type EmptyTrashResponse = IpcResult<EmptyTrashStatus>

export interface EmptyTrashStatusRequest {
  taskId: string
}

export interface OrganizeRequest {
  bookId: string
  status: BookStatus
  tagIds: string[]
}

export type OrganizeResponse = IpcResult<OrganizeRequest>

export interface SaveTagRequest {
  id: string | null
  name: string
}

export type SaveTagResponse = IpcResult<Tag>

export interface DeleteTagRequest {
  id: string
}

export type DeleteTagResponse = IpcResult<{ deleted: boolean }>

export type BookMetadataRequest =
  | { bookId: string; action: 'read' | 'restore' }
  | { bookId: string; action: 'save'; metadata: BookMetadata }

export type BookMetadataResponse = IpcResult<BookMetadataSnapshot>

export type BookCoverRequest =
  | { bookId: string; action: 'thumbnail' | 'choose' | 'discard' }
  | { bookId: string; action: 'save'; mode: 'default' | 'selected'; metadata: BookMetadata }

export type BookCoverResponse = IpcResult<string | null>

export interface ReaderOpenRequest {
  bookId: string
}

export type ReaderOpenResponse = IpcResult<{
  book: BookRecord
  content: string
  locator: Locator | null
}>

export interface ReaderUpdateProgressRequest {
  bookId: string
  locator: Locator
}

export type ReaderUpdateProgressResponse = IpcResult<{
  locator: Locator
  updatedAt: string
}>

export type ReadingActivitySignal = 'start' | 'interact' | 'position' | 'hide' | 'show' | 'end'

export interface ReadingActivityRequest {
  bookId: string
  signal: ReadingActivitySignal
  offset: number
}

export type ReadingActivityResponse = IpcResult<boolean>

export interface ReadingSummaryRequest {
  range: 7 | 30 | 'all'
}

export interface DailyReading {
  date: string
  seconds: number
  characters: number
}

export interface BookReading {
  bookId: string
  title: string
  percentage: number
  seconds: number
  characters: number
}

export interface ReadingSummary {
  seconds: number
  characters: number
  streak: number
  days: DailyReading[]
  books: BookReading[]
}

export type ReadingSummaryResponse = IpcResult<ReadingSummary>

export interface ReadingClearRequest {
  confirmed: true
}

export type ReadingClearResponse = IpcResult<boolean>

export type AnnotationMarkKind = 'highlight' | 'underline' | 'note'
export type AnnotationKind = 'bookmark' | AnnotationMarkKind

export interface AnnotationRecord {
  id: string
  bookId: string
  kind: AnnotationKind
  chapterId?: string | null
  chapterTitle?: string | null
  start: Locator
  end: Locator | null
  quote: string | null
  note: string | null
  /** The saved location cannot be used to jump in the current body. */
  orphaned?: boolean
  createdAt: string
  updatedAt: string
}

export interface AnnotationsListRequest extends PageRequest {
  bookId: string
}

export type AnnotationsListResponse = IpcResult<PageResponse<AnnotationRecord>>

export interface AnnotationCreateRequest {
  bookId: string
  /** The canonical body displayed by the reader when it captured start. */
  contentHash?: string
  kind: AnnotationKind
  start: Locator
  end: Locator | null
  quote: string | null
  note: string | null
}

export type AnnotationCreateResponse = IpcResult<AnnotationRecord>

export interface BookmarkDeleteRequest {
  bookId: string
  annotationId: string
}

export type BookmarkDeleteResponse = IpcResult<{ deleted: boolean }>

export interface AnnotationDeleteRequest extends BookmarkDeleteRequest {
  expectedUpdatedAt: string
}

export interface AnnotationUpdateRequest extends AnnotationDeleteRequest {
  kind: AnnotationMarkKind
  note: string | null
}

export interface AnnotationExportRequest {
  bookId: string
  format: 'md' | 'txt'
}

export type AnnotationExportResponse = IpcResult<{ state: 'saved' | 'cancelled' }>

export interface BackupCreateRequest {
  destination: 'file-dialog'
}

export type BackupCreateResponse = IpcResult<{ backupId: string }>

export type BackupRestoreRequest =
  | { source: 'file-dialog'; strategy: 'merge' }
  | { action: 'page'; sessionId: string; offset: number }
  | { action: 'discard'; sessionId: string }
  | { action: 'confirm'; sessionId: string; choices: { index: number; prefer: 'local' | 'incoming' }[] }

export interface RestorePreview {
  sessionId: string
  offset: number
  counts: { new: number; duplicate: number; conflict: number }
  items: { kind: 'new' | 'duplicate' | 'conflict'; title: string; differences: {
    field: string; local: string; incoming: string
  }[] }[]
}

export type BackupRestoreResponse = IpcResult<RestorePreview | { restoredBookCount: number } | { discarded: true }>

export interface UpdatesCheckRequest {
  initiatedBy: 'user' | 'startup'
}

export type UpdatesCheckResponse = IpcResult<UpdateCheckResult>

export interface UpdatesDecideRequest {
  action: 'confirm' | 'cancel' | 'install'
}

export type UpdatesSettingsRequest =
  | { action: 'read' }
  | { action: 'save'; checkOnStartup: boolean }

export type UpdatesSettingsResponse = IpcResult<UpdateSettings>

export type UpdatesPromptResponse = IpcResult<UpdatePromptSnapshot>

export interface TaskCancelRequest {
  taskId: string
}

export type TaskCancelResponse = IpcResult<{ accepted: true }>

export interface TaskSubscriptionRequest {
  subscriptionId: string
}

export interface TaskSnapshotsEvent {
  schemaVersion: 1
  subscriptionId: string
  snapshots: readonly TaskSnapshot[]
}

export type SearchQueryRequest = SearchQueryInput
export type SearchQueryResponse = IpcResult<SearchPage>
export interface SearchStatusRequest {
  readonly schemaVersion: 1
  readonly bookId: string
  readonly retry?: true
}
export type SearchStatusResponse = IpcResult<SearchIndexStatus>

/** Transport identity only; never part of a search fingerprint or worker input. */
export interface SearchCancelRequest {
  readonly schemaVersion: 1
  readonly clientId: string
  readonly requestId: number
}
export interface SearchCancellableRequest extends SearchCancelRequest {
  readonly query: SearchQueryInput
}
export type SearchCancellableResponse = IpcResult<SearchCancelRequest & { readonly page: SearchPage }>
/** accepted acknowledges an abort request, not worker exit or query completion. */
export type SearchCancelResponse = IpcResult<SearchCancelRequest & { readonly accepted: boolean }>

export type { ChapterLocateRequest, ChapterLocateResponse, ChapterPageRequest, ChapterPageResponse,
  ChapterStatusRequest, ChapterStatusResponse } from '../chapters/contracts'

export type { ChapterHideRequest, ChapterHiddenStatus, ChapterHiddenStatusResponse, ChapterHiddenPageRequest, ChapterHiddenPageResponse, ChapterRestoreRequest, ChapterMutationResponse } from '../chapters/contracts'
