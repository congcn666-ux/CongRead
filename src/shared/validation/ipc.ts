import { isBookRecord } from '../domain'
import { isEpubLocator, isPdfLocator, isTxtLocator, type Locator } from '../locator'
import { V1_IPC_CHANNELS } from '../ipc/channels'
import type {
  AnnotationCreateRequest,
  AnnotationRecord,
  AnnotationsListRequest,
  BackupCreateRequest,
  BackupRestoreRequest,
  ImageMetadata,
  LibraryBookSummary,
  LibraryImportRequest,
  LibraryListRequest,
  PageResponse,
  ReaderOpenRequest,
  ReaderUpdateProgressRequest,
  UpdatesCheckRequest,
} from '../ipc/contracts'
import type { IpcError, IpcErrorCode } from '../ipc/result'

export const MAX_PAGE_SIZE = 100
export const MAX_TEXT_SNIPPET_LENGTH = 1_000
export const MAX_IMAGE_METADATA_BYTES = 16 * 1024
const MAX_CURSOR_LENGTH = 512
const MAX_PATH_LENGTH = 32_768
const MAX_IMPORT_PATHS = 1_000
const MAX_ERROR_MESSAGE_LENGTH = 1_000

export type V1IpcChannel =
  | typeof V1_IPC_CHANNELS.library.list
  | typeof V1_IPC_CHANNELS.library.importFiles
  | typeof V1_IPC_CHANNELS.reader.open
  | typeof V1_IPC_CHANNELS.reader.updateProgress
  | typeof V1_IPC_CHANNELS.annotations.list
  | typeof V1_IPC_CHANNELS.annotations.create
  | typeof V1_IPC_CHANNELS.backup.create
  | typeof V1_IPC_CHANNELS.backup.restore
  | typeof V1_IPC_CHANNELS.updates.check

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
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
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

function isLocator(value: unknown): value is Locator {
  return isTxtLocator(value) || isEpubLocator(value) || isPdfLocator(value)
}

function isPageRequest(value: unknown): boolean {
  if (!isRecord(value)) return false
  return (
    (value.cursor === null || isBoundedString(value.cursor, MAX_CURSOR_LENGTH)) &&
    typeof value.pageSize === 'number' &&
    Number.isSafeInteger(value.pageSize) &&
    value.pageSize >= 1 &&
    value.pageSize <= MAX_PAGE_SIZE
  )
}

export function isImageMetadata(value: unknown): value is ImageMetadata {
  if (!isRecord(value) || !hasExactKeys(value, ['mimeType', 'width', 'height', 'byteLength', 'altText'])) return false
  if (new TextEncoder().encode(JSON.stringify(value)).byteLength > MAX_IMAGE_METADATA_BYTES) return false
  return (
    (value.mimeType === 'image/jpeg' || value.mimeType === 'image/png' || value.mimeType === 'image/webp') &&
    typeof value.width === 'number' && Number.isSafeInteger(value.width) && value.width > 0 &&
    typeof value.height === 'number' && Number.isSafeInteger(value.height) && value.height > 0 &&
    typeof value.byteLength === 'number' && Number.isSafeInteger(value.byteLength) && value.byteLength >= 0 &&
    isNullableBoundedString(value.altText, MAX_IMAGE_METADATA_BYTES)
  )
}

function isLibraryBookSummary(value: unknown): value is LibraryBookSummary {
  return isRecord(value) && hasExactKeys(value, ['book', 'cover']) && isBookRecord(value.book) &&
    (value.cover === null || isImageMetadata(value.cover))
}

function isAnnotationKind(value: unknown): boolean {
  return value === 'bookmark' || value === 'highlight' || value === 'underline' || value === 'note'
}

function isAnnotationRecord(value: unknown): value is AnnotationRecord {
  if (!isRecord(value) || !hasExactKeys(value, [
    'id', 'bookId', 'kind', 'start', 'end', 'quote', 'note', 'createdAt', 'updatedAt',
  ])) return false
  return (
    isBoundedString(value.id) && isBoundedString(value.bookId) && isAnnotationKind(value.kind) &&
    isLocator(value.start) && (value.end === null || isLocator(value.end)) &&
    isNullableBoundedString(value.quote) && isNullableBoundedString(value.note) &&
    isBoundedString(value.createdAt) && isBoundedString(value.updatedAt)
  )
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

function isPageResponse<T>(value: unknown, isItem: (candidate: unknown) => candidate is T): value is PageResponse<T> {
  return isRecord(value) && hasExactKeys(value, ['items', 'nextCursor']) && Array.isArray(value.items) &&
    value.items.length <= MAX_PAGE_SIZE && value.items.every(isItem) &&
    (value.nextCursor === null || isBoundedString(value.nextCursor, MAX_CURSOR_LENGTH))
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
        value.filePaths.length <= MAX_IMPORT_PATHS && value.filePaths.every((path) => isBoundedString(path, MAX_PATH_LENGTH))
    case V1_IPC_CHANNELS.reader.open:
      return hasExactKeys(value, ['bookId']) && isBoundedString(value.bookId)
    case V1_IPC_CHANNELS.reader.updateProgress:
      return hasExactKeys(value, ['bookId', 'locator']) && isBoundedString(value.bookId) && isLocator(value.locator)
    case V1_IPC_CHANNELS.annotations.list:
      return hasExactKeys(value, ['cursor', 'pageSize', 'bookId']) && isPageRequest(value) && isBoundedString(value.bookId)
    case V1_IPC_CHANNELS.annotations.create:
      return hasExactKeys(value, ['bookId', 'kind', 'start', 'end', 'quote', 'note']) &&
        isBoundedString(value.bookId) && isAnnotationKind(value.kind) && isLocator(value.start) &&
        (value.end === null || isLocator(value.end)) && isNullableBoundedString(value.quote) &&
        isNullableBoundedString(value.note)
    case V1_IPC_CHANNELS.backup.create:
      return hasExactKeys(value, ['destination']) && value.destination === 'file-dialog'
    case V1_IPC_CHANNELS.backup.restore:
      return hasExactKeys(value, ['source', 'strategy']) && value.source === 'file-dialog' && value.strategy === 'merge'
    case V1_IPC_CHANNELS.updates.check:
      return hasExactKeys(value, ['initiatedBy']) && (value.initiatedBy === 'user' || value.initiatedBy === 'startup')
  }
}

export function validateV1IpcResponse(channel: V1IpcChannel, value: unknown): boolean {
  switch (channel) {
    case V1_IPC_CHANNELS.library.list:
      return isResult(value, (candidate) => isPageResponse(candidate, isLibraryBookSummary))
    case V1_IPC_CHANNELS.library.importFiles:
      return isResult(value, (candidate) => isRecord(candidate) && hasExactKeys(candidate, ['acceptedTaskId']) &&
        (candidate.acceptedTaskId === null || isBoundedString(candidate.acceptedTaskId)))
    case V1_IPC_CHANNELS.reader.open:
      return isResult(value, (candidate) => isRecord(candidate) && hasExactKeys(candidate, ['book', 'content', 'locator']) &&
        isBookRecord(candidate.book) && typeof candidate.content === 'string' &&
        (candidate.locator === null || isLocator(candidate.locator)))
    case V1_IPC_CHANNELS.reader.updateProgress:
      return isResult(value, (candidate) => isRecord(candidate) && hasExactKeys(candidate, ['locator', 'updatedAt']) &&
        isLocator(candidate.locator) && isBoundedString(candidate.updatedAt))
    case V1_IPC_CHANNELS.annotations.list:
      return isResult(value, (candidate) => isPageResponse(candidate, isAnnotationRecord))
    case V1_IPC_CHANNELS.annotations.create:
      return isResult(value, isAnnotationRecord)
    case V1_IPC_CHANNELS.backup.create:
      return isResult(value, (candidate) => isRecord(candidate) && hasExactKeys(candidate, ['backupId']) &&
        isBoundedString(candidate.backupId))
    case V1_IPC_CHANNELS.backup.restore:
      return isResult(value, (candidate) => isRecord(candidate) && hasExactKeys(candidate, ['restoredBookCount']) &&
        typeof candidate.restoredBookCount === 'number' && Number.isSafeInteger(candidate.restoredBookCount) &&
        candidate.restoredBookCount >= 0)
    case V1_IPC_CHANNELS.updates.check:
      return isResult(value, (candidate) => isRecord(candidate) &&
        hasExactKeys(candidate, ['status', 'version', 'summary', 'downloadBytes']) &&
        (candidate.status === 'up-to-date' || candidate.status === 'available') &&
        isNullableBoundedString(candidate.version, 64) && isNullableBoundedString(candidate.summary) &&
        (candidate.downloadBytes === null || (typeof candidate.downloadBytes === 'number' &&
          Number.isSafeInteger(candidate.downloadBytes) && candidate.downloadBytes >= 0)))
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
  BackupCreateRequest,
  BackupRestoreRequest,
  UpdatesCheckRequest,
] | null = null
void requestTypeChecks
