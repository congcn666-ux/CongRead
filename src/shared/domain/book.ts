export type BookFormat = 'txt' | 'epub' | 'pdf'

export type BookStatus = 'unread' | 'reading' | 'finished'

export interface BookRecord {
  id: string
  format: BookFormat
  title: string
  author: string | null
  description: string | null
  contentHash: string
  sourceEncoding: string | null
  coverAssetId: string | null
  status: BookStatus
  importedAt: string
  lastReadAt: string | null
  deletedAt: string | null
}

const BOOK_RECORD_KEYS = new Set([
  'id',
  'format',
  'title',
  'author',
  'description',
  'contentHash',
  'sourceEncoding',
  'coverAssetId',
  'status',
  'importedAt',
  'lastReadAt',
  'deletedAt',
])

export function isBookFormat(value: unknown): value is BookFormat {
  return value === 'txt' || value === 'epub' || value === 'pdf'
}

export function isBookStatus(value: unknown): value is BookStatus {
  return value === 'unread' || value === 'reading' || value === 'finished'
}

function isString(value: unknown): value is string {
  return typeof value === 'string'
}

function isNonEmptyString(value: unknown): value is string {
  return isString(value) && value.length > 0
}

function isNullableString(value: unknown): value is string | null {
  return value === null || isString(value)
}

export function isBookRecord(value: unknown): value is BookRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (
    Object.keys(record).every((key) => BOOK_RECORD_KEYS.has(key)) &&
    isNonEmptyString(record.id) &&
    isBookFormat(record.format) &&
    isNonEmptyString(record.title) &&
    isNullableString(record.author) &&
    isNullableString(record.description) &&
    isNonEmptyString(record.contentHash) &&
    isNullableString(record.sourceEncoding) &&
    isNullableString(record.coverAssetId) &&
    isBookStatus(record.status) &&
    isNonEmptyString(record.importedAt) &&
    isNullableString(record.lastReadAt) &&
    isNullableString(record.deletedAt)
  )
}

export type BookMetadata = Pick<BookRecord, 'title' | 'author' | 'description'>

export interface BookMetadataSnapshot {
  current: BookMetadata
  imported: BookMetadata
}
