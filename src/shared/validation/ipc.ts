import { isChapterHideRequest, isChapterHiddenPageRequest, isChapterRestoreRequest, hiddenStatusMatches, hiddenPageMatches, chapterMutationMatches } from '../chapters/validation'
import { isBookRecord, isBookStatus, isTaskId, isTaskSnapshot, isTaskState, MAX_BOOK_TAGS, normalizeTagName,
  type BookMetadata, type ShelfBook, type Tag, type TrashBook } from '../domain'
import { chapterLocationMatches, chapterPageMatches, chapterStatusMatches, isChapterLocateRequest,
  isChapterPageRequest, isChapterStatusRequest } from '../chapters/validation'
import { isEpubLocator, isPdfLocator, isTxtLocator, type EpubLocator, type Locator, type PdfLocator, type TxtLocator } from '../locator'
import { MAX_BOOK_BYTES, MAX_CANONICAL_TEXT_UNITS } from '../models'
import { V1_IPC_CHANNELS } from '../ipc/channels'
import { isSearchIndexStatus, isSearchPage, parseSearchQuery, searchNavigationMatches, type SearchQuery } from '../search'
import { isUpdateCheckResult, isUpdatePromptSnapshot, isUpdateSettings } from '../updates'
import type {
  AnnotationCreateRequest,
  AnnotationMarkKind,
  AnnotationRecord,
  AnnotationUpdateRequest,
  AnnotationDeleteRequest,
  AnnotationsListRequest,
  BookmarkDeleteRequest,
  BackupCreateRequest,
  BackupRestoreRequest,
  BookCoverRequest,
  BookMetadataRequest,
  EmptyTrashFailure,
  EmptyTrashRequest,
  EmptyTrashStatus,
  EmptyTrashStatusRequest,
  ImageMetadata,
  LibraryBookSummary,
  LibraryImportRequest,
  LibraryListRequest,
  OrganizeRequest,
  PageRequest,
  PageResponse,
  PurgeBookRequest,
  RestoreBookRequest,
  SaveTagRequest,
  ReaderOpenRequest,
  ReaderUpdateProgressRequest,
  ReadingActivityRequest,
  ReadingClearRequest,
  ReadingSummary,
  ReadingSummaryRequest,
  UpdatesCheckRequest,
  UpdatesDecideRequest,
  TaskCancelRequest,
  TaskSnapshotsEvent,
  TaskSubscriptionRequest,
  SearchStatusRequest,
  SearchCancellableRequest, SearchCancelRequest,
} from '../ipc/contracts'
import type { IpcError, IpcErrorCode } from '../ipc/result'

export const MAX_PAGE_SIZE = 100
export const MAX_TEXT_SNIPPET_LENGTH = 1_000
export const MAX_IMAGE_METADATA_BYTES = 16 * 1024
export const MAX_COVER_THUMBNAIL_BYTES = 320 * 1024
export const MAX_READER_CONTENT_LENGTH = MAX_BOOK_BYTES
export const MAX_LOCATOR_CFI_LENGTH = 4_096
export const MAX_IMAGE_DIMENSION = 16_384
export const MAX_IMAGE_PIXELS = 64 * 1024 * 1024
export const MAX_IMAGE_BYTE_LENGTH = MAX_BOOK_BYTES
export const MAX_TASK_SNAPSHOT_COUNT = 1_000
export const MAX_TASK_SNAPSHOTS_EVENT_BYTES = 256 * 1024
export const MAX_SEARCH_RESPONSE_BYTES = 2 * 1024 * 1024
export const MAX_EMPTY_TRASH_FAILURES = 100
const MAX_CURSOR_LENGTH = 512
const MAX_PATH_LENGTH = 32_768
export const MAX_IMPORT_PATHS = 1_000
const MAX_ERROR_MESSAGE_LENGTH = 1_000
const MAX_IDENTIFIER_LENGTH = 256
const MAX_ENCODING_LENGTH = 64
const MAX_TIMESTAMP_LENGTH = 64
const MAX_BOOK_DESCRIPTION_LENGTH = 100_000
const BOOK_METADATA_CONTROL = /[\p{Cc}\p{Cs}\u2028\u2029]/u
const PNG_DATA_URL_PREFIX = 'data:image/png;base64,'
const MAX_COVER_BASE64_LENGTH = 4 * Math.ceil(MAX_COVER_THUMBNAIL_BYTES / 3)

export type V1IpcChannel =
  | typeof V1_IPC_CHANNELS.library.list
  | typeof V1_IPC_CHANNELS.library.importFiles
  | typeof V1_IPC_CHANNELS.library.shelfPage
  | typeof V1_IPC_CHANNELS.library.trashPage
  | typeof V1_IPC_CHANNELS.library.restoreBook
  | typeof V1_IPC_CHANNELS.library.purgeBook
  | typeof V1_IPC_CHANNELS.library.emptyTrash
  | typeof V1_IPC_CHANNELS.library.emptyTrashStatus
  | typeof V1_IPC_CHANNELS.library.tagPage
  | typeof V1_IPC_CHANNELS.library.organize
  | typeof V1_IPC_CHANNELS.library.saveTag
  | typeof V1_IPC_CHANNELS.library.deleteTag
  | typeof V1_IPC_CHANNELS.library.metadata
  | typeof V1_IPC_CHANNELS.library.cover
  | typeof V1_IPC_CHANNELS.reader.open
  | typeof V1_IPC_CHANNELS.reader.updateProgress
  | typeof V1_IPC_CHANNELS.stats.activity
  | typeof V1_IPC_CHANNELS.stats.summary
  | typeof V1_IPC_CHANNELS.stats.clear
  | typeof V1_IPC_CHANNELS.annotations.list
  | typeof V1_IPC_CHANNELS.annotations.create
  | typeof V1_IPC_CHANNELS.annotations.deleteBookmark
  | typeof V1_IPC_CHANNELS.annotations.listMarks
  | typeof V1_IPC_CHANNELS.annotations.update
  | typeof V1_IPC_CHANNELS.annotations.deleteMark
  | typeof V1_IPC_CHANNELS.annotations.exportBook
  | typeof V1_IPC_CHANNELS.backup.create
  | typeof V1_IPC_CHANNELS.backup.restore
  | typeof V1_IPC_CHANNELS.updates.check
  | typeof V1_IPC_CHANNELS.updates.prompt
  | typeof V1_IPC_CHANNELS.updates.decide
  | typeof V1_IPC_CHANNELS.updates.settings
  | typeof V1_IPC_CHANNELS.tasks.cancel
  | typeof V1_IPC_CHANNELS.search.query
  | typeof V1_IPC_CHANNELS.search.status
  | typeof V1_IPC_CHANNELS.search.queryCancellable
  | typeof V1_IPC_CHANNELS.search.cancel
  | typeof V1_IPC_CHANNELS.chapters.status
  | typeof V1_IPC_CHANNELS.chapters.page
  | typeof V1_IPC_CHANNELS.chapters.locate
  | typeof V1_IPC_CHANNELS.chapters.hide
  | typeof V1_IPC_CHANNELS.chapters.hiddenStatus
  | typeof V1_IPC_CHANNELS.chapters.hiddenPage
  | typeof V1_IPC_CHANNELS.chapters.restore

const IPC_ERROR_CODES: ReadonlySet<IpcErrorCode> = new Set([
  'INVALID_REQUEST',
  'UNSUPPORTED_VERSION',
  'NOT_FOUND',
  'CONFLICT',
  'CANCELLED',
  'PERMISSION_DENIED',
  'FILE_NOT_FOUND',
  'FILE_NOT_READABLE',
  'UNSUPPORTED_FORMAT',
  'CONTENT_TOO_LARGE',
  'STORAGE_FAILED',
  'INTERNAL_ERROR',
])

function isRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function isDenseArray<T>(value: readonly T[], predicate: (item: T) => boolean): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index) || !predicate(value[index]!)) return false
  }
  return true
}

function hasExactKeys(record: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  const keys = Object.keys(record)
  const allowed = new Set([...required, ...optional])
  return required.every((key) => Object.hasOwn(record, key)) && keys.every((key) => allowed.has(key))
}

function isBoundedString(value: unknown, maxLength = MAX_TEXT_SNIPPET_LENGTH): value is string {
  return typeof value === 'string' && value.length <= maxLength
}

function isNullableBoundedString(value: unknown, maxLength = MAX_TEXT_SNIPPET_LENGTH): value is string | null {
  return value === null || isBoundedString(value, maxLength)
}

function isNonEmptyBoundedString(value: unknown, maxLength: number): value is string {
  return isBoundedString(value, maxLength) && value.trim().length > 0
}

function isBoundedLocatorQuote(locator: Locator): boolean {
  if (locator.quote === undefined) return true
  return (
    isNonEmptyBoundedString(locator.quote.exact, MAX_TEXT_SNIPPET_LENGTH) &&
    (locator.quote.prefix === undefined || isBoundedString(locator.quote.prefix)) &&
    (locator.quote.suffix === undefined || isBoundedString(locator.quote.suffix))
  )
}

export function isBoundedLocator(value: unknown): value is Locator {
  if (!isTxtLocator(value) && !isEpubLocator(value) && !isPdfLocator(value)) return false
  if (!isBoundedLocatorQuote(value)) return false
  return value.format !== 'epub' || isNonEmptyBoundedString(value.cfi, MAX_LOCATOR_CFI_LENGTH)
}

const isLocator = isBoundedLocator

function isBoundedBookRecord(value: unknown): boolean {
  if (!isBookRecord(value)) return false
  return (
    isNonEmptyBoundedString(value.id, MAX_IDENTIFIER_LENGTH) &&
    isNonEmptyBoundedString(value.title, MAX_TEXT_SNIPPET_LENGTH) &&
    isNullableBoundedString(value.author) &&
    isNullableBoundedString(value.description) &&
    isNonEmptyBoundedString(value.contentHash, MAX_IDENTIFIER_LENGTH) &&
    isNullableBoundedString(value.sourceEncoding, MAX_ENCODING_LENGTH) &&
    isNullableBoundedString(value.coverAssetId, MAX_IDENTIFIER_LENGTH) &&
    isNonEmptyBoundedString(value.importedAt, MAX_TIMESTAMP_LENGTH) &&
    isNullableBoundedString(value.lastReadAt, MAX_TIMESTAMP_LENGTH) &&
    isNullableBoundedString(value.deletedAt, MAX_TIMESTAMP_LENGTH)
  )
}

function isPageRequest(value: unknown): value is PageRequest {
  if (!isRecord(value)) return false
  return (
    (value.cursor === null || isBoundedString(value.cursor, MAX_CURSOR_LENGTH)) &&
    typeof value.pageSize === 'number' &&
    Number.isSafeInteger(value.pageSize) &&
    value.pageSize >= 1 &&
    value.pageSize <= MAX_PAGE_SIZE
  )
}

function isPageCursor(value: unknown): value is string {
  return isNonEmptyBoundedString(value, MAX_CURSOR_LENGTH) && !value.includes('\0')
}

function isShelfPageRequest(value: unknown): value is PageRequest {
  return isRecord(value) && hasExactKeys(value, ['cursor', 'pageSize']) && isPageRequest(value) &&
    (value.cursor === null || isPageCursor(value.cursor))
}

export function isTrashPageRequest(value: unknown): value is PageRequest {
  if (!isShelfPageRequest(value)) return false
  if (value.cursor === null) return true
  const [deletedAt, id, extra] = value.cursor.split('|')
  return extra === undefined && isTrashTimestamp(deletedAt) && isCanonicalUuidV4(id)
}

function isTrashTimestamp(value: unknown): value is string {
  return typeof value === 'string' && value.length === 24 && isTimestamp(value)
}

export function isRestoreBookRequest(value: unknown): value is RestoreBookRequest {
  return isRecord(value) && hasExactKeys(value, ['bookId', 'deletedAt']) &&
    isCanonicalUuidV4(value.bookId) && isTrashTimestamp(value.deletedAt)
}

export function isPurgeBookRequest(value: unknown): value is PurgeBookRequest {
  if (!isRecord(value) || !hasExactKeys(value, ['bookId', 'deletedAt', 'confirmed']) ||
    !isCanonicalUuidV4(value.bookId) || !isTrashTimestamp(value.deletedAt)) return false
  const confirmation = Object.getOwnPropertyDescriptor(value, 'confirmed')
  return confirmation?.enumerable === true && confirmation.value === true
}

export function isEmptyTrashRequest(value: unknown): value is EmptyTrashRequest {
  if (!isRecord(value) || Reflect.ownKeys(value).length !== 1) return false
  const confirmation = Object.getOwnPropertyDescriptor(value, 'confirmed')
  return confirmation?.enumerable === true && confirmation.value === true
}

export function isEmptyTrashStatusRequest(value: unknown): value is EmptyTrashStatusRequest {
  return isRecord(value) && hasExactKeys(value, ['taskId']) && isTaskId(value.taskId)
}

function isEmptyTrashCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isEmptyTrashFailure(value: unknown): value is EmptyTrashFailure {
  return isRecord(value) && hasExactKeys(value, ['bookId', 'title', 'code', 'message']) &&
    isCanonicalUuidV4(value.bookId) && isNonEmptyBoundedString(value.title, MAX_TEXT_SNIPPET_LENGTH) &&
    typeof value.code === 'string' && IPC_ERROR_CODES.has(value.code as IpcErrorCode) &&
    isNonEmptyBoundedString(value.message, MAX_ERROR_MESSAGE_LENGTH)
}

function isEmptyTrashStatus(value: unknown): value is EmptyTrashStatus {
  if (!isRecord(value) || !hasExactKeys(value, [
    'taskId', 'state', 'total', 'processed', 'succeeded', 'failed', 'cancelled', 'failures',
  ])) return false
  if (!isTaskId(value.taskId) || !isTaskState(value.state) ||
    !isEmptyTrashCount(value.total) || !isEmptyTrashCount(value.processed) ||
    !isEmptyTrashCount(value.succeeded) || !isEmptyTrashCount(value.failed) ||
    !isEmptyTrashCount(value.cancelled) || !Array.isArray(value.failures) ||
    value.failures.length > MAX_EMPTY_TRASH_FAILURES ||
    Object.keys(value.failures).length !== value.failures.length ||
    !value.failures.every(isEmptyTrashFailure)) return false
  return value.succeeded + value.failed === value.processed &&
    value.processed + value.cancelled <= value.total &&
    value.failures.length <= value.failed
}

function isTagIds(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= MAX_BOOK_TAGS && Object.keys(value).length === value.length &&
    [...value].every(isIdentifier) && new Set(value).size === value.length
}

function isShelfBook(value: unknown): value is ShelfBook {
  return isRecord(value) && hasExactKeys(value, ['id', 'title', 'author', 'status', 'importedAt', 'lastReadAt', 'percentage', 'tagIds'], ['coverAssetId']) &&
    isIdentifier(value.id) && isNonEmptyBoundedString(value.title, MAX_TEXT_SNIPPET_LENGTH) &&
    isNullableBoundedString(value.author) && isBookStatus(value.status) && isTimestamp(value.importedAt) &&
    (value.lastReadAt === null || isTimestamp(value.lastReadAt)) &&
    (!Object.hasOwn(value, 'coverAssetId') || isIdentifier(value.coverAssetId)) &&
    typeof value.percentage === 'number' && value.percentage >= 0 && value.percentage <= 100 && isTagIds(value.tagIds)
}

function isTrashBook(value: unknown): value is TrashBook {
  return isRecord(value) && hasExactKeys(value, ['id', 'title', 'author', 'deletedAt']) &&
    isCanonicalUuidV4(value.id) && isNonEmptyBoundedString(value.title, MAX_TEXT_SNIPPET_LENGTH) &&
    isNullableBoundedString(value.author) && isTrashTimestamp(value.deletedAt)
}

function isTag(value: unknown): value is Tag {
  return isRecord(value) && hasExactKeys(value, ['id', 'name']) && isIdentifier(value.id) &&
    typeof value.name === 'string' && normalizeTagName(value.name) === value.name
}

function isOrganizeRequest(value: unknown): value is OrganizeRequest {
  return isRecord(value) && hasExactKeys(value, ['bookId', 'status', 'tagIds']) &&
    isIdentifier(value.bookId) && isBookStatus(value.status) && isTagIds(value.tagIds)
}

function isSaveTagRequest(value: unknown): value is SaveTagRequest {
  return isRecord(value) && hasExactKeys(value, ['id', 'name']) &&
    (value.id === null || isIdentifier(value.id)) && normalizeTagName(value.name) !== null
}

function isBookMetadata(value: unknown): value is BookMetadata {
  return isRecord(value) && hasExactKeys(value, ['title', 'author', 'description']) &&
    isNonEmptyBoundedString(value.title, MAX_TEXT_SNIPPET_LENGTH) && isNullableBoundedString(value.author) &&
    isNullableBoundedString(value.description, MAX_BOOK_DESCRIPTION_LENGTH)
}

export function isBookMetadataRequest(value: unknown): value is BookMetadataRequest {
  if (!isRecord(value) || !isTaskId(value.bookId)) return false
  if (value.action === 'read' || value.action === 'restore') return hasExactKeys(value, ['bookId', 'action'])
  if (value.action !== 'save' || !hasExactKeys(value, ['bookId', 'action', 'metadata']) || !isBookMetadata(value.metadata)) return false
  const { title, author, description } = value.metadata
  return !BOOK_METADATA_CONTROL.test(title) && !BOOK_METADATA_CONTROL.test(author ?? '') &&
    !BOOK_METADATA_CONTROL.test(description?.replace(/\r?\n/g, '') ?? '')
}

export function isBookCoverRequest(value: unknown): value is BookCoverRequest {
  if (!isRecord(value)) return false
  if (value.action === 'thumbnail' || value.action === 'choose' || value.action === 'discard') {
    return hasExactKeys(value, ['bookId', 'action']) && isTaskId(value.bookId)
  }
  return value.action === 'save' && hasExactKeys(value, ['bookId', 'action', 'mode', 'metadata']) &&
    (value.mode === 'default' || value.mode === 'selected') &&
    isBookMetadataRequest({ bookId: value.bookId, action: 'save', metadata: value.metadata })
}

function isCoverThumbnail(value: unknown): boolean {
  if (typeof value !== 'string' || value.length > PNG_DATA_URL_PREFIX.length + MAX_COVER_BASE64_LENGTH ||
    !value.startsWith(PNG_DATA_URL_PREFIX)) return false
  const encoded = value.slice(PNG_DATA_URL_PREFIX.length)
  if (encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(encoded)) return false
  const padding = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0
  return encoded.length / 4 * 3 - padding <= MAX_COVER_THUMBNAIL_BYTES
}

function bookMetadataMatches(value: unknown, request: BookMetadataRequest): boolean {
  // Historical import snapshots can contain characters that new edits reject.
  if (!isRecord(value) || !hasExactKeys(value, ['current', 'imported']) ||
    !isBookMetadata(value.current) || !isBookMetadata(value.imported)) return false
  const { current, imported } = value
  switch (request.action) {
    case 'read': return true
    case 'restore':
      return current.title === imported.title && current.author === imported.author && current.description === imported.description
    case 'save':
      return current.title === request.metadata.title.trim() && current.author === (request.metadata.author?.trim() || null) &&
        current.description === (request.metadata.description?.replace(/\r\n/g, '\n').trim() || null)
  }
}

export function isImageMetadata(value: unknown): value is ImageMetadata {
  if (!isRecord(value) || !hasExactKeys(value, ['mimeType', 'width', 'height', 'byteLength', 'altText'])) return false
  const isValid = (
    (value.mimeType === 'image/jpeg' || value.mimeType === 'image/png' || value.mimeType === 'image/webp') &&
    typeof value.width === 'number' && Number.isSafeInteger(value.width) && value.width > 0 && value.width <= MAX_IMAGE_DIMENSION &&
    typeof value.height === 'number' && Number.isSafeInteger(value.height) && value.height > 0 && value.height <= MAX_IMAGE_DIMENSION &&
    value.width * value.height <= MAX_IMAGE_PIXELS &&
    typeof value.byteLength === 'number' && Number.isSafeInteger(value.byteLength) && value.byteLength >= 0 &&
    value.byteLength <= MAX_IMAGE_BYTE_LENGTH &&
    isNullableBoundedString(value.altText)
  )
  if (!isValid) return false
  try {
    return new TextEncoder().encode(JSON.stringify(value)).byteLength <= MAX_IMAGE_METADATA_BYTES
  } catch {
    return false
  }
}

function isLibraryBookSummary(value: unknown): value is LibraryBookSummary {
  return isRecord(value) && hasExactKeys(value, ['book', 'cover']) && isBoundedBookRecord(value.book) &&
    (value.cover === null || isImageMetadata(value.cover))
}

function isAnnotationMarkKind(value: unknown): value is AnnotationMarkKind {
  return value === 'highlight' || value === 'underline' || value === 'note'
}

function isIdentifier(value: unknown): value is string {
  return isNonEmptyBoundedString(value, MAX_IDENTIFIER_LENGTH) && !value.includes('\0')
}

function isMarkText(value: unknown): value is string {
  return isNonEmptyBoundedString(value, MAX_TEXT_SNIPPET_LENGTH) && !/[\0\uD800-\uDFFF]/u.test(value)
}

function isMarkNote(kind: AnnotationMarkKind, value: unknown): value is string | null {
  return kind === 'note' ? isMarkText(value) : value === null
}

interface TxtMarkFields {
  kind: AnnotationMarkKind
  start: TxtLocator
  end: TxtLocator
  quote: string
  note: string | null
}

interface EpubMarkFields {
  kind: AnnotationMarkKind
  start: EpubLocator
  end: EpubLocator
  quote: string
  note: string | null
}

interface PdfMarkFields {
  kind: AnnotationMarkKind
  start: PdfLocator
  end: PdfLocator
  quote: string
  note: string | null
}

function hasTxtMarkFields(value: Partial<Record<keyof TxtMarkFields, unknown>>): value is TxtMarkFields {
  const { kind, start, end, quote, note } = value
  return isAnnotationMarkKind(kind) && isMarkNote(kind, note) && isTxtLocator(start) && isTxtLocator(end) &&
    isBoundedLocatorQuote(start) && isBoundedLocatorQuote(end) && end.offset > start.offset &&
    isMarkText(quote) && quote.length === end.offset - start.offset
}

function hasEpubMarkFields(value: Partial<Record<keyof EpubMarkFields, unknown>>): value is EpubMarkFields {
  const { kind, start, end, quote, note } = value
  return isAnnotationMarkKind(kind) && isMarkNote(kind, note) && isEpubLocator(start) && isEpubLocator(end) &&
    isNonEmptyBoundedString(start.cfi, MAX_LOCATOR_CFI_LENGTH) &&
    isNonEmptyBoundedString(end.cfi, MAX_LOCATOR_CFI_LENGTH) &&
    isBoundedLocatorQuote(start) && isBoundedLocatorQuote(end) &&
    end.spineIndex >= start.spineIndex && isMarkText(quote)
}

function hasPdfMarkFields(value: Partial<Record<keyof PdfMarkFields, unknown>>): value is PdfMarkFields {
  const { kind, start, end, quote, note } = value
  return isAnnotationMarkKind(kind) && isMarkNote(kind, note) && isPdfLocator(start) && isPdfLocator(end) &&
    isBoundedLocatorQuote(start) && isBoundedLocatorQuote(end) &&
    end.pageIndex >= start.pageIndex && isMarkText(quote)
}

function isTimestamp(value: unknown): value is string {
  if (!isBoundedString(value, MAX_TIMESTAMP_LENGTH)) return false
  const time = Date.parse(value)
  return Number.isFinite(time) && new Date(time).toISOString() === value
}

export { isTimestamp as isAnnotationTimestamp }

function isAnnotationRecord(value: unknown): value is AnnotationRecord {
  if (!isRecord(value) || !hasExactKeys(value, [
    'id', 'bookId', 'kind', 'start', 'end', 'quote', 'note', 'createdAt', 'updatedAt',
  ], ['chapterId', 'chapterTitle', 'orphaned'])) return false
  if (Object.hasOwn(value, 'orphaned') && typeof value.orphaned !== 'boolean') return false
  if (Object.hasOwn(value, 'chapterId') !== Object.hasOwn(value, 'chapterTitle')) return false
  if (Object.hasOwn(value, 'chapterId')) {
    if (value.chapterId !== null && !isNonEmptyBoundedString(value.chapterId, MAX_IDENTIFIER_LENGTH)) return false
    if (value.chapterTitle !== null && !isNonEmptyBoundedString(value.chapterTitle, MAX_TEXT_SNIPPET_LENGTH)) return false
    if (value.chapterId !== null && value.chapterTitle === null) return false
    if (!isTimestamp(value.createdAt) || !isTimestamp(value.updatedAt) || value.createdAt > value.updatedAt) return false
  }
  return (
    isNonEmptyBoundedString(value.id, MAX_IDENTIFIER_LENGTH) &&
    isNonEmptyBoundedString(value.bookId, MAX_IDENTIFIER_LENGTH) && (value.kind === 'bookmark' || isAnnotationMarkKind(value.kind)) &&
    isLocator(value.start) && (value.end === null || isLocator(value.end)) &&
    isNullableBoundedString(value.quote) && isNullableBoundedString(value.note) &&
    isBoundedString(value.createdAt) && isBoundedString(value.updatedAt)
  )
}

export function isTxtBookmarkRecord(value: unknown): value is AnnotationRecord {
  return isAnnotationRecord(value) && value.kind === 'bookmark' && isTxtLocator(value.start) &&
    value.end === null && value.note === null && value.chapterId !== undefined && value.chapterTitle !== undefined
}

export function isEpubBookmarkRecord(value: unknown): value is AnnotationRecord {
  return isAnnotationRecord(value) && value.kind === 'bookmark' && isEpubLocator(value.start) &&
    value.end === null && value.note === null && value.chapterId !== undefined && value.chapterTitle !== undefined
}

export function isPdfBookmarkRecord(value: unknown): value is AnnotationRecord {
  return isAnnotationRecord(value) && value.kind === 'bookmark' && isPdfLocator(value.start) &&
    isBoundedLocatorQuote(value.start) &&
    value.end === null && value.note === null && value.chapterId !== undefined && value.chapterTitle !== undefined
}

export function isTxtMarkRecord(value: unknown): value is AnnotationRecord & TxtMarkFields {
  return isAnnotationRecord(value) && hasTxtMarkFields(value) && isIdentifier(value.bookId) &&
    isIdentifier(value.id) && isTimestamp(value.createdAt) && isTimestamp(value.updatedAt) &&
    Date.parse(value.createdAt) <= Date.parse(value.updatedAt)
}

export function isEpubMarkRecord(value: unknown): value is AnnotationRecord & EpubMarkFields {
  return isAnnotationRecord(value) && hasEpubMarkFields(value) && isIdentifier(value.bookId) &&
    isIdentifier(value.id) && isTimestamp(value.createdAt) && isTimestamp(value.updatedAt) &&
    Date.parse(value.createdAt) <= Date.parse(value.updatedAt)
}

export function isPdfMarkRecord(value: unknown): value is AnnotationRecord & PdfMarkFields {
  return isAnnotationRecord(value) && hasPdfMarkFields(value) && isIdentifier(value.bookId) &&
    isIdentifier(value.id) && isTimestamp(value.createdAt) && isTimestamp(value.updatedAt) &&
    Date.parse(value.createdAt) <= Date.parse(value.updatedAt)
}

function isContentHash(value: unknown): value is string {
  return typeof value === 'string' && value.length === 64 && /^[a-f0-9]{64}$/.test(value)
}

function isAnnotationCreateRequest(value: Record<string, unknown>): boolean {
  if (!hasExactKeys(value, ['bookId', 'kind', 'start', 'end', 'quote', 'note'], ['contentHash']) ||
    !isNonEmptyBoundedString(value.bookId, MAX_IDENTIFIER_LENGTH)) return false
  if (value.kind === 'bookmark') {
    return (!Object.hasOwn(value, 'contentHash') || isContentHash(value.contentHash)) && isLocator(value.start) &&
      (value.end === null || isLocator(value.end)) && isNullableBoundedString(value.quote) && isNullableBoundedString(value.note)
  }
  return Object.hasOwn(value, 'contentHash') && isContentHash(value.contentHash) &&
    isIdentifier(value.bookId) && (hasTxtMarkFields(value) || hasEpubMarkFields(value) || hasPdfMarkFields(value))
}

function isAnnotationMutationTarget(value: Record<string, unknown>): boolean {
  return isIdentifier(value.bookId) && isIdentifier(value.annotationId) && isTimestamp(value.expectedUpdatedAt)
}

function isIpcError(value: unknown): value is IpcError {
  return isRecord(value) && hasExactKeys(value, ['code', 'message']) &&
    typeof value.code === 'string' && IPC_ERROR_CODES.has(value.code as IpcErrorCode) &&
    isBoundedString(value.message, MAX_ERROR_MESSAGE_LENGTH)
}

function isResult(value: unknown, isSuccessValue: (candidate: unknown) => boolean): boolean {
  if (!isRecord(value) || typeof value.ok !== 'boolean') return false
  if (value.ok) return hasExactKeys(value, ['ok', 'value']) && isSuccessValue(value.value)
  return hasExactKeys(value, ['ok', 'error']) && isIpcError(value.error)
}

function isCanonicalUuidV4(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)
}

export { isCanonicalUuidV4 as isSearchBookId }

/** IPC only exposes one canonical book; library aggregation is a separate feature. */
export function parseBookSearchRequest(value: unknown): SearchQuery {
  const query = parseSearchQuery(value)
  if (query.scope.kind !== 'book' || !isCanonicalUuidV4(query.scope.bookId)) throw new TypeError('Invalid search request')
  if (query.filters.bookIds && !query.filters.bookIds.every(isCanonicalUuidV4)) throw new TypeError('Invalid search request')
  return query
}

export function parseSearchIpcRequest(value: unknown): SearchQuery {
  const query = parseSearchQuery(value)
  if (query.scope.kind === 'book' && !isCanonicalUuidV4(query.scope.bookId)) throw new TypeError('Invalid search request')
  if (query.filters.bookIds && !query.filters.bookIds.every(isCanonicalUuidV4)) throw new TypeError('Invalid search request')
  return query
}

export function isSearchCancelRequest(value: unknown): value is SearchCancelRequest {
  return isRecord(value) && hasExactKeys(value, ['schemaVersion', 'clientId', 'requestId']) &&
    value.schemaVersion === 1 && isCanonicalUuidV4(value.clientId) && typeof value.requestId === 'number' &&
    Number.isSafeInteger(value.requestId) && value.requestId > 0
}

/** Detach/normalize the inner query without admitting transport fields into it. */
export function parseCancellableSearchRequest(value: unknown): SearchCancellableRequest {
  if (!isRecord(value) || !hasExactKeys(value, ['schemaVersion', 'clientId', 'requestId', 'query']) ||
    !isSearchCancelRequest({ schemaVersion: value.schemaVersion, clientId: value.clientId, requestId: value.requestId })) {
    throw new TypeError('Invalid cancellable search request')
  }
  const { sort: _sort, ...query } = parseSearchIpcRequest(value.query)
  return Object.freeze({ schemaVersion: 1, clientId: value.clientId as string, requestId: value.requestId as number,
    query: Object.freeze(query) })
}

function searchControlMatches(value: unknown, request: SearchCancelRequest, extra: string): value is Record<string, unknown> {
  return isRecord(value) && hasExactKeys(value, ['schemaVersion', 'clientId', 'requestId', extra]) &&
    value.schemaVersion === 1 && value.clientId === request.clientId && value.requestId === request.requestId
}

function boundedSearchResponse(value: unknown): boolean {
  try { return new TextEncoder().encode(JSON.stringify(value)).byteLength <= MAX_SEARCH_RESPONSE_BYTES } catch { return false }
}

function searchPageMatches(value: unknown, request: unknown): boolean {
  if (!isSearchPage(value)) return false
  const query = parseSearchIpcRequest(request)
  const coverage = value.coverage
  const fold = (text: string) => text.replace(/[A-Z]/g, (letter) => letter.toLowerCase())
  if (query.scope.kind === 'book') {
    const scopeBookId = query.scope.bookId
    if (coverage.indexedBooks + coverage.pendingBooks + coverage.failedBooks + coverage.unsupportedBooks > 1 ||
      value.state === 'partial' || value.groups !== undefined) return false
    return searchNavigationMatches(value, query) && value.items.length <= query.pageSize && value.items.every((item) =>
      item.bookId === scopeBookId && query.filters.fields.includes(item.field) &&
      query.filters.formats.includes(item.locator.format) && item.matchLength === query.keyword.length &&
      fold(item.snippet.text.slice(item.snippet.highlight.start, item.snippet.highlight.end)) === fold(query.keyword))
  }
  if (value.navigation !== undefined || value.items.length > query.pageSize) return false
  const allowedBookIds = query.filters.bookIds && query.filters.bookIds.length > 0 ? query.filters.bookIds : null
  if (value.groups && (
    value.groups.byBook.some((group) => !isCanonicalUuidV4(group.bookId) || (allowedBookIds !== null && !allowedBookIds.includes(group.bookId))) ||
    value.groups.byField.some((group) => !query.filters.fields.includes(group.field))
  )) return false
  return value.items.every((item) =>
    isCanonicalUuidV4(item.bookId) && (allowedBookIds === null || allowedBookIds.includes(item.bookId)) &&
    query.filters.fields.includes(item.field) && query.filters.formats.includes(item.locator.format) &&
    item.matchLength === query.keyword.length &&
    fold(item.snippet.text.slice(item.snippet.highlight.start, item.snippet.highlight.end)) === fold(query.keyword))
}

export function isTaskSubscriptionRequest(value: unknown): value is TaskSubscriptionRequest {
  return isRecord(value) && hasExactKeys(value, ['subscriptionId']) && isTaskId(value.subscriptionId)
}

export function isTaskSnapshotsEvent(value: unknown): value is TaskSnapshotsEvent {
  if (!isRecord(value) || !hasExactKeys(value, ['schemaVersion', 'subscriptionId', 'snapshots']) ||
    value.schemaVersion !== 1 || !isTaskId(value.subscriptionId) || !Array.isArray(value.snapshots) ||
    value.snapshots.length > MAX_TASK_SNAPSHOT_COUNT || !value.snapshots.every(isTaskSnapshot)) return false
  try {
    return new TextEncoder().encode(JSON.stringify(value)).byteLength <= MAX_TASK_SNAPSHOTS_EVENT_BYTES
  } catch {
    return false
  }
}

function isPageResponse<T>(value: unknown, isItem: (candidate: unknown) => candidate is T): value is PageResponse<T> {
  return isRecord(value) && hasExactKeys(value, ['items', 'nextCursor']) && Array.isArray(value.items) &&
    value.items.length <= MAX_PAGE_SIZE && [...value.items].every(isItem) &&
    (value.nextCursor === null || isBoundedString(value.nextCursor, MAX_CURSOR_LENGTH))
}

function shelfPageMatches<T extends { id: string }>(value: unknown, request: PageRequest, isItem: (candidate: unknown) => candidate is T): value is PageResponse<T> {
  return isPageResponse(value, isItem) && value.items.length <= request.pageSize &&
    Object.keys(value.items).length === value.items.length &&
    new Set(value.items.map(({ id }) => id)).size === value.items.length &&
    (value.nextCursor === null || (isPageCursor(value.nextCursor) && value.nextCursor !== request.cursor &&
      value.items.length === request.pageSize))
}

function trashPageMatches(value: unknown, request: PageRequest): boolean {
  if (!shelfPageMatches(value, request, isTrashBook)) return false
  const last = value.items.at(-1)
  return value.nextCursor === null || (last !== undefined && value.nextCursor === `${last.deletedAt}|${last.id}`)
}

function annotationsPageMatches(page: PageResponse<AnnotationRecord>, request: unknown): boolean {
  return isRecord(request) && typeof request.pageSize === 'number' && page.items.length <= request.pageSize &&
    (page.nextCursor === null || (page.nextCursor.length > 0 && page.nextCursor !== request.cursor &&
      page.items.length === request.pageSize)) && page.items.every((record) => record.bookId === request.bookId)
}

function markLocatorMatches(locator: TxtLocator, requested: TxtLocator): boolean {
  return locator.offset === requested.offset && locator.quote?.exact === requested.quote?.exact &&
    locator.quote?.prefix === requested.quote?.prefix && locator.quote?.suffix === requested.quote?.suffix
}

function epubMarkLocatorMatches(locator: EpubLocator, requested: EpubLocator): boolean {
  return locator.cfi === requested.cfi && locator.spineIndex === requested.spineIndex &&
    locator.quote?.exact === requested.quote?.exact &&
    locator.quote?.prefix === requested.quote?.prefix && locator.quote?.suffix === requested.quote?.suffix
}

function pdfMarkLocatorMatches(locator: PdfLocator, requested: PdfLocator): boolean {
  return locator.pageIndex === requested.pageIndex &&
    locator.x === requested.x && locator.y === requested.y &&
    locator.quote?.exact === requested.quote?.exact &&
    locator.quote?.prefix === requested.quote?.prefix && locator.quote?.suffix === requested.quote?.suffix
}

function annotationCreateMatches(value: unknown, request: unknown): boolean {
  if (!isAnnotationRecord(value)) return false
  if (value.kind === 'bookmark') {
    return request === undefined || (isRecord(request) && request.bookId === value.bookId && request.kind === value.kind &&
      (!isTxtLocator(request.start) || (isTxtLocator(value.start) && request.start.offset === value.start.offset)) &&
      (!isEpubLocator(request.start) || (isEpubLocator(value.start) &&
        request.start.cfi === value.start.cfi && request.start.spineIndex === value.start.spineIndex)) &&
      (!isPdfLocator(request.start) || (isPdfLocator(value.start) &&
        request.start.pageIndex === value.start.pageIndex &&
        request.start.x === value.start.x && request.start.y === value.start.y)))
  }
  if (isTxtMarkRecord(value)) {
    return value.orphaned !== true && isRecord(request) && isAnnotationCreateRequest(request) &&
      hasTxtMarkFields(request) && request.bookId === value.bookId && request.kind === value.kind &&
      markLocatorMatches(value.start, request.start) && markLocatorMatches(value.end, request.end) &&
      request.quote === value.quote && request.note === value.note
  }
  if (isEpubMarkRecord(value)) {
    return value.orphaned !== true && isRecord(request) && isAnnotationCreateRequest(request) &&
      hasEpubMarkFields(request) && request.bookId === value.bookId && request.kind === value.kind &&
      epubMarkLocatorMatches(value.start, request.start) && epubMarkLocatorMatches(value.end, request.end) &&
      request.quote === value.quote && request.note === value.note
  }
  if (isPdfMarkRecord(value)) {
    return value.orphaned !== true && isRecord(request) && isAnnotationCreateRequest(request) &&
      hasPdfMarkFields(request) && request.bookId === value.bookId && request.kind === value.kind &&
      pdfMarkLocatorMatches(value.start, request.start) && pdfMarkLocatorMatches(value.end, request.end) &&
      request.quote === value.quote && request.note === value.note
  }
  return false
}

function isDeleteResponse(value: unknown): boolean {
  return isRecord(value) && hasExactKeys(value, ['deleted']) && typeof value.deleted === 'boolean'
}

export function isReadingActivityRequest(value: unknown): value is ReadingActivityRequest {
  if (!isRecord(value) || !hasExactKeys(value, ['bookId', 'signal', 'offset'])) return false
  const { bookId, signal, offset } = value
  return isIdentifier(bookId) &&
    (signal === 'start' || signal === 'interact' || signal === 'position' || signal === 'hide' || signal === 'show' || signal === 'end') &&
    typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0 && offset <= MAX_CANONICAL_TEXT_UNITS
}

export function isReadingSummaryRequest(value: unknown): value is ReadingSummaryRequest {
  return isRecord(value) && hasExactKeys(value, ['range']) &&
    (value.range === 7 || value.range === 30 || value.range === 'all')
}

export function isReadingClearRequest(value: unknown): value is ReadingClearRequest {
  if (!isRecord(value) || Reflect.ownKeys(value).length !== 1) return false
  const confirmation = Object.getOwnPropertyDescriptor(value, 'confirmed')
  return confirmation?.enumerable === true && confirmation.value === true
}

function isReadingCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function parseReadingDate(value: unknown): number {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN
  const time = Date.parse(value)
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value ? time : NaN
}

function isReadingSummary(value: unknown, range: ReadingSummaryRequest['range']): value is ReadingSummary {
  if (!isRecord(value) || !hasExactKeys(value, ['seconds', 'characters', 'streak', 'days', 'books']) ||
    !isReadingCount(value.seconds) || !isReadingCount(value.characters) || !isReadingCount(value.streak) ||
    !Array.isArray(value.days) || !Array.isArray(value.books) ||
    (range !== 'all' && value.days.length !== range) ||
    Object.keys(value.days).length !== value.days.length || Object.keys(value.books).length !== value.books.length) return false

  // Date labels are parsed as UTC solely to compare calendar days, independent of DST.
  const dayMilliseconds = 24 * 60 * 60 * 1000
  let previousDay: number | undefined
  for (const day of value.days) {
    if (!isRecord(day) || !hasExactKeys(day, ['date', 'seconds', 'characters']) ||
      !isReadingCount(day.seconds) || !isReadingCount(day.characters)) return false
    const time = parseReadingDate(day.date)
    if (!Number.isFinite(time) || (previousDay !== undefined &&
      (time <= previousDay || (range !== 'all' && time - previousDay !== dayMilliseconds)))) return false
    previousDay = time
  }

  const bookIds = new Set<string>()
  for (const book of value.books) {
    if (!isRecord(book) || !hasExactKeys(book, ['bookId', 'title', 'percentage', 'seconds', 'characters']) ||
      !isIdentifier(book.bookId) || bookIds.has(book.bookId) || !isNonEmptyBoundedString(book.title, MAX_TEXT_SNIPPET_LENGTH) ||
      typeof book.percentage !== 'number' || !(book.percentage >= 0 && book.percentage <= 100) ||
      !isReadingCount(book.seconds) || !isReadingCount(book.characters)) return false
    bookIds.add(book.bookId)
  }
  return true
}

export function validateV1IpcRequest(channel: V1IpcChannel, value: unknown): boolean {
  if (!isRecord(value)) return false
  switch (channel) {
    case V1_IPC_CHANNELS.library.list:
      return hasExactKeys(value, ['cursor', 'pageSize', 'includeDeleted']) && isPageRequest(value) &&
        typeof value.includeDeleted === 'boolean'
    case V1_IPC_CHANNELS.library.importFiles:
      return hasExactKeys(value, ['source', 'filePaths']) &&
        (value.source === 'file-dialog' || value.source === 'drop') && Array.isArray(value.filePaths) &&
        value.filePaths.length >= 1 && value.filePaths.length <= MAX_IMPORT_PATHS &&
        value.filePaths.every((path) => isNonEmptyBoundedString(path, MAX_PATH_LENGTH))
    case V1_IPC_CHANNELS.library.shelfPage:
    case V1_IPC_CHANNELS.library.tagPage:
      return isShelfPageRequest(value)
    case V1_IPC_CHANNELS.library.trashPage:
      return isTrashPageRequest(value)
    case V1_IPC_CHANNELS.library.restoreBook:
      return isRestoreBookRequest(value)
    case V1_IPC_CHANNELS.library.purgeBook:
      return isPurgeBookRequest(value)
    case V1_IPC_CHANNELS.library.emptyTrash:
      return isEmptyTrashRequest(value)
    case V1_IPC_CHANNELS.library.emptyTrashStatus:
      return isEmptyTrashStatusRequest(value)
    case V1_IPC_CHANNELS.library.organize:
      return isOrganizeRequest(value)
    case V1_IPC_CHANNELS.library.saveTag:
      return isSaveTagRequest(value)
    case V1_IPC_CHANNELS.library.deleteTag:
      return hasExactKeys(value, ['id']) && isIdentifier(value.id)
    case V1_IPC_CHANNELS.library.metadata:
      return isBookMetadataRequest(value)
    case V1_IPC_CHANNELS.library.cover:
      return isBookCoverRequest(value)
    case V1_IPC_CHANNELS.reader.open:
      return hasExactKeys(value, ['bookId']) && isNonEmptyBoundedString(value.bookId, MAX_IDENTIFIER_LENGTH)
    case V1_IPC_CHANNELS.reader.updateProgress:
      return hasExactKeys(value, ['bookId', 'locator']) &&
        isNonEmptyBoundedString(value.bookId, MAX_IDENTIFIER_LENGTH) && isLocator(value.locator)
    case V1_IPC_CHANNELS.stats.activity:
      return isReadingActivityRequest(value)
    case V1_IPC_CHANNELS.stats.summary:
      return isReadingSummaryRequest(value)
    case V1_IPC_CHANNELS.stats.clear:
      return isReadingClearRequest(value)
    case V1_IPC_CHANNELS.annotations.list:
      return hasExactKeys(value, ['cursor', 'pageSize', 'bookId']) && isPageRequest(value) &&
        isNonEmptyBoundedString(value.bookId, MAX_IDENTIFIER_LENGTH)
    case V1_IPC_CHANNELS.annotations.create:
      return isAnnotationCreateRequest(value)
    case V1_IPC_CHANNELS.annotations.deleteBookmark:
      return hasExactKeys(value, ['bookId', 'annotationId']) &&
        isIdentifier(value.bookId) && isIdentifier(value.annotationId)
    case V1_IPC_CHANNELS.annotations.listMarks:
      return hasExactKeys(value, ['cursor', 'pageSize', 'bookId']) && isPageRequest(value) &&
        isIdentifier(value.bookId) && (value.cursor === null || isPageCursor(value.cursor))
    case V1_IPC_CHANNELS.annotations.update:
      return hasExactKeys(value, ['bookId', 'annotationId', 'kind', 'note', 'expectedUpdatedAt']) &&
        isAnnotationMutationTarget(value) && isAnnotationMarkKind(value.kind) && isMarkNote(value.kind, value.note)
    case V1_IPC_CHANNELS.annotations.deleteMark:
      return hasExactKeys(value, ['bookId', 'annotationId', 'expectedUpdatedAt']) && isAnnotationMutationTarget(value)
    case V1_IPC_CHANNELS.annotations.exportBook:
      return hasExactKeys(value, ['bookId', 'format']) && isCanonicalUuidV4(value.bookId) &&
        (value.format === 'md' || value.format === 'txt')
    case V1_IPC_CHANNELS.backup.create:
      return hasExactKeys(value, ['destination']) && value.destination === 'file-dialog'
    case V1_IPC_CHANNELS.backup.restore:
      if (value.action === undefined) return hasExactKeys(value, ['source', 'strategy']) &&
        value.source === 'file-dialog' && value.strategy === 'merge'
      if (!isCanonicalUuidV4(value.sessionId)) return false
      if (value.action === 'discard') return hasExactKeys(value, ['action', 'sessionId'])
      if (value.action === 'page') return hasExactKeys(value, ['action', 'sessionId', 'offset']) && restoreIndex(value.offset)
      return value.action === 'confirm' && hasExactKeys(value, ['action', 'sessionId', 'choices']) &&
        Array.isArray(value.choices) && value.choices.length <= 20000 &&
        isDenseArray(value.choices, choice =>
          isRecord(choice) && hasExactKeys(choice, ['index', 'prefer']) && restoreIndex(choice.index) &&
          (choice.prefer === 'incoming' || choice.prefer === 'local'))
    case V1_IPC_CHANNELS.updates.check:
      return hasExactKeys(value, ['initiatedBy']) && (value.initiatedBy === 'user' || value.initiatedBy === 'startup')
    case V1_IPC_CHANNELS.updates.prompt:
      return hasExactKeys(value, [])
    case V1_IPC_CHANNELS.updates.decide:
      return hasExactKeys(value, ['action']) && (value.action === 'confirm' || value.action === 'cancel' || value.action === 'install')
    case V1_IPC_CHANNELS.updates.settings:
      if (value.action === 'read') return hasExactKeys(value, ['action'])
      return value.action === 'save' && hasExactKeys(value, ['action', 'checkOnStartup']) && typeof value.checkOnStartup === 'boolean'
    case V1_IPC_CHANNELS.tasks.cancel:
      return hasExactKeys(value, ['taskId']) && isTaskId(value.taskId)
    case V1_IPC_CHANNELS.search.query:
      try { parseSearchIpcRequest(value); return true } catch { return false }
    case V1_IPC_CHANNELS.search.status:
      return hasExactKeys(value, ['schemaVersion', 'bookId'], ['retry']) && value.schemaVersion === 1 &&
        isCanonicalUuidV4(value.bookId) && (!('retry' in value) || Object.getOwnPropertyDescriptor(value, 'retry')?.value === true)
    case V1_IPC_CHANNELS.search.queryCancellable:
      try { parseCancellableSearchRequest(value); return true } catch { return false }
    case V1_IPC_CHANNELS.search.cancel:
      return isSearchCancelRequest(value)
    case V1_IPC_CHANNELS.chapters.hiddenStatus:
    case V1_IPC_CHANNELS.chapters.status:
      return isChapterStatusRequest(value)
    case V1_IPC_CHANNELS.chapters.hide:
      return isChapterHideRequest(value)
    case V1_IPC_CHANNELS.chapters.hiddenPage:
      return isChapterHiddenPageRequest(value)
    case V1_IPC_CHANNELS.chapters.restore:
      return isChapterRestoreRequest(value)
    case V1_IPC_CHANNELS.chapters.page:
      return isChapterPageRequest(value)
    case V1_IPC_CHANNELS.chapters.locate:
      return isChapterLocateRequest(value)
  }
}

function restoreIndex(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 20000
}

function validRestoreResponse(value: unknown, request: unknown) {
  if (!isRecord(value)) return false
  const action = isRecord(request) ? request.action : undefined
  if (action === 'discard') return hasExactKeys(value, ['discarded']) && value.discarded === true
  if (action === 'confirm' || !request) return hasExactKeys(value, ['restoredBookCount']) && restoreIndex(value.restoredBookCount)
  const counts = value.counts
  if (!hasExactKeys(value, ['sessionId','offset','counts','items']) || !isCanonicalUuidV4(value.sessionId) ||
      !restoreIndex(value.offset) || !isRecord(counts) || !hasExactKeys(counts, ['new','duplicate','conflict']) ||
      !restoreIndex(counts.new) || !restoreIndex(counts.duplicate) || !restoreIndex(counts.conflict)) return false
  if (action === 'page' && isRecord(request) && (value.sessionId !== request.sessionId || value.offset !== request.offset)) return false
  const total = counts.new + counts.duplicate + counts.conflict
  return total <= 20000 && Array.isArray(value.items) && value.items.length === Math.min(10, total - value.offset) &&
    value.items.every(item => isRecord(item) && hasExactKeys(item, ['kind','title','differences']) &&
      (item.kind === 'new' || item.kind === 'duplicate' || item.kind === 'conflict') &&
      typeof item.title === 'string' && item.title.length <= 2000 && Array.isArray(item.differences) &&
      item.differences.length <= 5 && (item.kind === 'conflict') === (item.differences.length > 0) &&
      item.differences.every(diff => isRecord(diff) && hasExactKeys(diff, ['field','local','incoming']) &&
        typeof diff.field === 'string' && diff.field.length <= 10 && typeof diff.local === 'string' &&
        typeof diff.incoming === 'string' && diff.local.length <= 200000 && diff.incoming.length <= 200000))
}

function isSupportedBookmarkRecord(value: unknown): value is AnnotationRecord {
  return isTxtBookmarkRecord(value) || isEpubBookmarkRecord(value) || isPdfBookmarkRecord(value)
}

function isSupportedMarkRecord(value: unknown): value is AnnotationRecord {
  return isTxtMarkRecord(value) || isEpubMarkRecord(value) || isPdfMarkRecord(value)
}

export function validateV1IpcResponse(channel: V1IpcChannel, value: unknown, request?: unknown): boolean {
  switch (channel) {
    case V1_IPC_CHANNELS.library.list:
      return isResult(value, (candidate) => isPageResponse(candidate, isLibraryBookSummary))
    case V1_IPC_CHANNELS.library.importFiles:
      return isResult(value, (candidate) => isRecord(candidate) && hasExactKeys(candidate, ['acceptedTaskId']) &&
        (candidate.acceptedTaskId === null ||
          isNonEmptyBoundedString(candidate.acceptedTaskId, MAX_IDENTIFIER_LENGTH)))
    case V1_IPC_CHANNELS.library.shelfPage:
      return isShelfPageRequest(request) && isResult(value, (candidate) => shelfPageMatches(candidate, request, isShelfBook))
    case V1_IPC_CHANNELS.library.trashPage:
      return isTrashPageRequest(request) && isResult(value, (candidate) => trashPageMatches(candidate, request))
    case V1_IPC_CHANNELS.library.restoreBook:
      return isRestoreBookRequest(request) && isResult(value, (candidate) => isRestoreBookRequest(candidate) &&
        candidate.bookId === request.bookId && candidate.deletedAt === request.deletedAt)
    case V1_IPC_CHANNELS.library.purgeBook:
      return isPurgeBookRequest(request) && isResult(value, (candidate) => isRestoreBookRequest(candidate) &&
        candidate.bookId === request.bookId && candidate.deletedAt === request.deletedAt)
    case V1_IPC_CHANNELS.library.emptyTrash:
      return isEmptyTrashRequest(request) && isResult(value, isEmptyTrashStatus)
    case V1_IPC_CHANNELS.library.emptyTrashStatus:
      return isEmptyTrashStatusRequest(request) && isResult(value, (candidate) =>
        isEmptyTrashStatus(candidate) && candidate.taskId === request.taskId)
    case V1_IPC_CHANNELS.library.tagPage:
      return isShelfPageRequest(request) && isResult(value, (candidate) => shelfPageMatches(candidate, request, isTag))
    case V1_IPC_CHANNELS.library.organize: {
      if (!isOrganizeRequest(request)) return false
      const { bookId, status, tagIds } = request
      const requestedTagIds = new Set(tagIds)
      return isResult(value, (candidate) => isOrganizeRequest(candidate) && candidate.bookId === bookId &&
        candidate.status === status && candidate.tagIds.length === tagIds.length &&
        candidate.tagIds.every((id) => requestedTagIds.has(id)))
    }
    case V1_IPC_CHANNELS.library.saveTag:
      return isSaveTagRequest(request) && isResult(value, (candidate) => isTag(candidate) &&
        (request.id === null || candidate.id === request.id) && candidate.name === normalizeTagName(request.name))
    case V1_IPC_CHANNELS.library.deleteTag:
      return validateV1IpcRequest(channel, request) && isResult(value, isDeleteResponse)
    case V1_IPC_CHANNELS.library.metadata:
      return isBookMetadataRequest(request) && isResult(value, (candidate) => bookMetadataMatches(candidate, request))
    case V1_IPC_CHANNELS.library.cover:
      return isBookCoverRequest(request) && isResult(value, (candidate) => candidate === null ||
        ((request.action === 'thumbnail' || request.action === 'choose') && isCoverThumbnail(candidate)))
    case V1_IPC_CHANNELS.reader.open:
      return isResult(value, (candidate) => isRecord(candidate) && hasExactKeys(candidate, ['book', 'content', 'locator']) &&
        isBoundedBookRecord(candidate.book) && isBoundedString(candidate.content, MAX_READER_CONTENT_LENGTH) &&
        (candidate.locator === null || isLocator(candidate.locator)))
    case V1_IPC_CHANNELS.reader.updateProgress:
      return isResult(value, (candidate) => isRecord(candidate) && hasExactKeys(candidate, ['locator', 'updatedAt']) &&
        isLocator(candidate.locator) && isBoundedString(candidate.updatedAt))
    case V1_IPC_CHANNELS.stats.activity:
    case V1_IPC_CHANNELS.stats.clear:
      return isResult(value, (candidate) => typeof candidate === 'boolean')
    case V1_IPC_CHANNELS.stats.summary:
      return isReadingSummaryRequest(request) && isResult(value, (candidate) => isReadingSummary(candidate, request.range))
    case V1_IPC_CHANNELS.annotations.list:
      return isResult(value, (candidate) => isPageResponse(candidate, isSupportedBookmarkRecord) && (request === undefined ||
        annotationsPageMatches(candidate, request)))
    case V1_IPC_CHANNELS.annotations.create:
      return isResult(value, (record) => annotationCreateMatches(record, request))
    case V1_IPC_CHANNELS.annotations.deleteBookmark:
      return isResult(value, isDeleteResponse)
    case V1_IPC_CHANNELS.annotations.listMarks:
      return validateV1IpcRequest(channel, request) && isResult(value, (candidate) =>
        isPageResponse(candidate, isSupportedMarkRecord) && annotationsPageMatches(candidate, request) &&
        new Set(candidate.items.map((record) => record.id)).size === candidate.items.length)
    case V1_IPC_CHANNELS.annotations.update: {
      if (!validateV1IpcRequest(channel, request)) return false
      const { bookId, annotationId, kind, note, expectedUpdatedAt } = request as AnnotationUpdateRequest
      const expected = Date.parse(expectedUpdatedAt)
      return isResult(value, (record) => isSupportedMarkRecord(record) && record.bookId === bookId && record.id === annotationId &&
        record.kind === kind && record.note === note && Date.parse(record.createdAt) <= expected &&
        Date.parse(record.updatedAt) > expected)
    }
    case V1_IPC_CHANNELS.annotations.deleteMark:
      return validateV1IpcRequest(channel, request) && isResult(value, isDeleteResponse)
    case V1_IPC_CHANNELS.annotations.exportBook:
      return isResult(value, (candidate) => isRecord(candidate) && hasExactKeys(candidate, ['state']) &&
        (candidate.state === 'saved' || candidate.state === 'cancelled'))
    case V1_IPC_CHANNELS.backup.create:
      return isResult(value, (candidate) => isRecord(candidate) && hasExactKeys(candidate, ['backupId']) &&
        isNonEmptyBoundedString(candidate.backupId, MAX_IDENTIFIER_LENGTH))
    case V1_IPC_CHANNELS.backup.restore:
      return isResult(value, candidate => validRestoreResponse(candidate, request))
    case V1_IPC_CHANNELS.updates.check:
      return isResult(value, isUpdateCheckResult)
    case V1_IPC_CHANNELS.updates.prompt:
    case V1_IPC_CHANNELS.updates.decide:
      return isResult(value, isUpdatePromptSnapshot)
    case V1_IPC_CHANNELS.updates.settings:
      return isResult(value, isUpdateSettings)
    case V1_IPC_CHANNELS.tasks.cancel:
      return isResult(value, (candidate) => isRecord(candidate) && hasExactKeys(candidate, ['accepted']) &&
        candidate.accepted === true)
    case V1_IPC_CHANNELS.search.query:
      try {
        return validateV1IpcRequest(channel, request) && isResult(value, (candidate) => searchPageMatches(candidate, request)) && boundedSearchResponse(value)
      } catch { return false }
    case V1_IPC_CHANNELS.search.status:
      try {
        return validateV1IpcRequest(channel, request) && isResult(value, (candidate) =>
          isSearchIndexStatus(candidate) && candidate.bookId === (request as SearchStatusRequest).bookId) && boundedSearchResponse(value)
      } catch { return false }
    case V1_IPC_CHANNELS.search.queryCancellable:
      try {
        const normalized = parseCancellableSearchRequest(request)
        return isResult(value, (candidate) => searchControlMatches(candidate, normalized, 'page') &&
          searchPageMatches(candidate.page, normalized.query)) && boundedSearchResponse(value)
      } catch { return false }
    case V1_IPC_CHANNELS.search.cancel:
      try {
        return isSearchCancelRequest(request) && isResult(value, (candidate) =>
          searchControlMatches(candidate, request, 'accepted') && typeof candidate.accepted === 'boolean') && boundedSearchResponse(value)
      } catch { return false }
    case V1_IPC_CHANNELS.chapters.hiddenStatus:
      try { return isChapterStatusRequest(request) && isResult(value, (candidate) => hiddenStatusMatches(candidate, request)) } catch { return false }
    case V1_IPC_CHANNELS.chapters.hiddenPage:
      try { return isChapterHiddenPageRequest(request) && isResult(value, (candidate) => hiddenPageMatches(candidate, request)) } catch { return false }
    case V1_IPC_CHANNELS.chapters.hide:
      try { return isChapterHideRequest(request) && isResult(value, (candidate) => chapterMutationMatches(candidate, request)) } catch { return false }
    case V1_IPC_CHANNELS.chapters.restore:
      try { return isChapterRestoreRequest(request) && isResult(value, (candidate) => chapterMutationMatches(candidate, request)) } catch { return false }
    case V1_IPC_CHANNELS.chapters.status:
      try { return isChapterStatusRequest(request) && isResult(value, (candidate) => chapterStatusMatches(candidate, request)) }
      catch { return false }
    case V1_IPC_CHANNELS.chapters.page:
      try { return isChapterPageRequest(request) && isResult(value, (candidate) => chapterPageMatches(candidate, request)) }
      catch { return false }
    case V1_IPC_CHANNELS.chapters.locate:
      try { return isChapterLocateRequest(request) && isResult(value, (candidate) => chapterLocationMatches(candidate, request)) }
      catch { return false }
  }
}

// Compile-time checks keep runtime guards aligned with their public request shapes.
const requestTypeChecks: [
  LibraryListRequest,
  LibraryImportRequest,
  ReaderOpenRequest,
  ReaderUpdateProgressRequest,
  AnnotationsListRequest,
  AnnotationCreateRequest,
  AnnotationDeleteRequest,
  AnnotationUpdateRequest,
  BookmarkDeleteRequest,
  BackupCreateRequest,
  BackupRestoreRequest,
  UpdatesCheckRequest,
  UpdatesDecideRequest,
  TaskCancelRequest,
] | null = null
void requestTypeChecks
