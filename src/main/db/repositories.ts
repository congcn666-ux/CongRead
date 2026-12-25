import { saveBackup } from '../services/backup/save'
import { prepareRestoreSession } from '../services/backup/restore-session'
import { recoverPublications } from '../services/backup/restore-files'
import type { BookMetadata, BookMetadataSnapshot, BookRecord } from '../../shared/domain'
import type { DatabaseSync } from 'node:sqlite'
import { isBookRecord, isBookStatus, normalizeTagName, MAX_BOOK_TAGS, type BookStatus } from '../../shared/domain'
import { initialBookStatus } from './initial-book-status'
import { SqliteTagsRepository } from './tags-repository'
import { SqliteReadingSessions } from './reading-sessions'
import { SqliteCovers } from './covers'
import { SqliteImportJobs } from './import-jobs'
import type { ShelfBook, TrashBook } from '../../shared/domain'
import type { PageRequest, PageResponse } from '../../shared/ipc'
import { isTrashPageRequest, MAX_PAGE_SIZE } from '../../shared/validation'
import {
  LOCATOR_SCHEMA_VERSION,
  isEpubLocator,
  isPdfLocator,
  isTxtLocatorWithinBounds,
  type Locator,
} from '../../shared/locator'
import type { Book, LanguageMode, ReaderSettings, ReaderSettingsUpdate, ThemeMode } from '../../shared/models'
import {
  DEFAULT_LANGUAGE_MODE,
  DEFAULT_THEME_MODE,
  applyReaderSettingsUpdate,
  calculatePercentage,
  isLanguageMode,
  isSourceEncoding,
  sortBooksByRecent,
} from '../../shared/models'
import { DEFAULT_READER_TYPOGRAPHY, isReaderTypography, type ReaderTypography } from '../../shared/reader-typography'
import {
  hasBookPreferencesOverride,
  isBookPreferencesOverride,
  mergeBookPreferencesOverride,
  type BookPreferencesOverride,
} from '../../shared/reader-preferences'
import type {
  LibraryOrganizationRepositoryContract,
  LibraryRepositoryContract,
  RepositoryContext,
  SettingsRepositoryContract,
} from '../services/repository-contracts'
import { AppError } from '../services/errors'
import { DEFAULT_UPDATE_SETTINGS, isUpdateSettings, type UpdateSettings } from '../../shared/updates'
import { matchesPendingImport } from '../services/import/ownership'
import { DatabaseConnection, StorageError } from './connection'
import { migrateDatabase } from './migrations'
import { DATABASE_MIGRATIONS } from './schema'
import { SqliteChaptersRepository } from './chapters-repository'
import { SqliteEncodingRepository } from './encoding-repository'
import { SqliteAnnotationsRepository } from './annotations-repository'
import { validateSearchBookFacts, type SearchFactSnapshot, type SearchBookFacts } from '../services/search/query-book'
import { createIndexFactSnapshot, validateIndexBookPage, type IndexFactSnapshot } from '../services/search/index-facts'

const BOOK_ROW_KEYS = new Set([
  'id', 'format', 'title', 'author', 'description', 'contentHash', 'sourceEncoding', 'coverAssetId',
  'status', 'importedAt', 'lastReadAt', 'deletedAt', 'importedTitle', 'importedAuthor',
  'importedDescription', 'originalFileName', 'originalPath', 'contentLength', 'locatorSchemaVersion',
  'locatorFormat', 'locatorJson', 'percentage', 'progressUpdatedAt',
])

const SETTINGS_ROW_KEYS = new Set([
  'schemaVersion', 'theme', 'fontFamily', 'fontSize', 'lineHeight', 'paragraphSpacing', 'contentWidth',
  'textAlign', 'readingMode', 'language', 'updatedAt',
])

const BOOK_SELECT = `
SELECT
  b.id AS id, b.format AS format, b.title AS title, b.author AS author,
  b.description AS description, b.content_hash AS contentHash,
  b.source_encoding AS sourceEncoding, b.cover_asset_id AS coverAssetId,
  b.status AS status, b.imported_at AS importedAt, b.last_read_at AS lastReadAt,
  b.deleted_at AS deletedAt, b.imported_title AS importedTitle,
  b.imported_author AS importedAuthor, b.imported_description AS importedDescription,
  b.original_file_name AS originalFileName, b.original_path AS originalPath,
  b.content_length AS contentLength, p.locator_schema_version AS locatorSchemaVersion,
  p.locator_format AS locatorFormat, p.locator_json AS locatorJson,
  p.percentage AS percentage, p.updated_at AS progressUpdatedAt
FROM books b
LEFT JOIN reading_progress p ON p.book_id = b.id`

const SETTINGS_SELECT_V1 = `SELECT
  schema_version AS schemaVersion, theme AS theme, font_family AS fontFamily, font_size AS fontSize,
  line_height AS lineHeight, paragraph_spacing AS paragraphSpacing, content_width AS contentWidth,
  text_align AS textAlign, reading_mode AS readingMode, updated_at AS updatedAt
FROM reader_settings WHERE id = 1`

const SETTINGS_SELECT_V8 = `SELECT
  schema_version AS schemaVersion, theme AS theme, font_family AS fontFamily, font_size AS fontSize,
  line_height AS lineHeight, paragraph_spacing AS paragraphSpacing, content_width AS contentWidth,
  text_align AS textAlign, reading_mode AS readingMode, language AS language, updated_at AS updatedAt
FROM reader_settings WHERE id = 1`

function hasLanguageColumn(database: DatabaseSync): boolean {
  const columns = database.prepare("SELECT name FROM pragma_table_info('reader_settings')").all() as { name?: string }[]
  return columns.some((column) => column.name === 'language')
}

function selectSettingsRow(database: DatabaseSync): unknown {
  if (hasLanguageColumn(database)) return database.prepare(SETTINGS_SELECT_V8).get()
  const row = database.prepare(SETTINGS_SELECT_V1).get() as Record<string, unknown> | undefined
  return row === undefined ? undefined : { ...row, language: DEFAULT_LANGUAGE_MODE }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function hasExactKeys(record: Record<string, unknown>, keys: ReadonlySet<string>): boolean {
  const actual = Object.keys(record)
  return actual.length === keys.size && actual.every((key) => keys.has(key))
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string'
}

function isIsoTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const date = new Date(value)
  return Number.isFinite(date.valueOf()) && date.toISOString() === value
}

function isNullableIsoTimestamp(value: unknown): value is string | null {
  return value === null || isIsoTimestamp(value)
}

function corrupt(): never {
  throw new StorageError('CORRUPT')
}

function isValidBookRecord(value: unknown): value is BookRecord {
  return isBookRecord(value) &&
    value.id.length <= 128 && value.title.trim().length > 0 && value.title.length <= 1000 &&
    (value.author === null || value.author.length <= 1000) &&
    (value.description === null || value.description.length <= 100000) &&
    /^[0-9a-f]{64}$/.test(value.contentHash) && isIsoTimestamp(value.importedAt) &&
    isNullableIsoTimestamp(value.lastReadAt) && isNullableIsoTimestamp(value.deletedAt) &&
    (value.sourceEncoding === null || (value.sourceEncoding.length > 0 && value.sourceEncoding.length <= 64)) &&
    (value.coverAssetId === null || (value.coverAssetId.length > 0 && value.coverAssetId.length <= 128))
}

function parseLocator(serialized: string, contentLength: number): Locator {
  let value: unknown
  try {
    value = JSON.parse(serialized) as unknown
  } catch {
    return corrupt()
  }
  if (isTxtLocatorWithinBounds(value, contentLength) || isEpubLocator(value) || isPdfLocator(value)) return value
  return corrupt()
}

export interface StoredProgress {
  locator: Locator
  percentage: number
  updatedAt: string | null
}

export interface StoredBook {
  book: BookRecord
  importedTitle: string
  importedAuthor: string | null
  importedDescription: string | null
  originalFileName: string
  originalPath: string | null
  contentLength: number
  progress: StoredProgress | null
}

export interface CreateStoredBookInput extends StoredBook {}

export interface ReaderSettingsRecord extends ReaderTypography {
  schemaVersion: number
  theme: Exclude<ThemeMode, 'sepia'> | 'eye-care'
  readingMode: 'scroll' | 'paged'
  language: LanguageMode
  updatedAt: string
}

export const DEFAULT_READER_SETTINGS_RECORD: Readonly<Omit<ReaderSettingsRecord, 'updatedAt'>> = Object.freeze({
  schemaVersion: 1,
  theme: DEFAULT_THEME_MODE,
  ...DEFAULT_READER_TYPOGRAPHY,
  readingMode: 'scroll',
  language: DEFAULT_LANGUAGE_MODE,
})

export function toStoredTheme(themeMode: ThemeMode): ReaderSettingsRecord['theme'] {
  return themeMode === 'sepia' ? 'eye-care' : themeMode
}

function toReaderSettings({ schemaVersion, theme, readingMode, language, updatedAt, ...typography }: ReaderSettingsRecord): ReaderSettings {
  return { ...typography, themeMode: theme === 'eye-care' ? 'sepia' : theme, readingMode, language }
}

function parseBookRow(value: unknown): StoredBook {
  if (!isRecord(value) || !hasExactKeys(value, BOOK_ROW_KEYS)) return corrupt()
  const book: BookRecord = {
    id: value.id as string,
    format: value.format as BookRecord['format'],
    title: value.title as string,
    author: value.author as string | null,
    description: value.description as string | null,
    contentHash: value.contentHash as string,
    sourceEncoding: value.sourceEncoding as string | null,
    coverAssetId: value.coverAssetId as string | null,
    status: value.status as BookRecord['status'],
    importedAt: value.importedAt as string,
    lastReadAt: value.lastReadAt as string | null,
    deletedAt: value.deletedAt as string | null,
  }
  if (
    !isValidBookRecord(book) ||
    typeof value.importedTitle !== 'string' || value.importedTitle.trim().length === 0 || value.importedTitle.length > 1000 ||
    !isNullableString(value.importedAuthor) || (value.importedAuthor !== null && value.importedAuthor.length > 1000) ||
    !isNullableString(value.importedDescription) || (value.importedDescription !== null && value.importedDescription.length > 100000) ||
    typeof value.originalFileName !== 'string' || value.originalFileName.length === 0 || value.originalFileName.length > 1000 ||
    !isNullableString(value.originalPath) || (value.originalPath !== null && (value.originalPath.length === 0 || value.originalPath.length > 32767)) ||
    typeof value.contentLength !== 'number' || !Number.isSafeInteger(value.contentLength) || value.contentLength < 0
  ) return corrupt()

  const progressValues = [value.locatorSchemaVersion, value.locatorFormat, value.locatorJson, value.percentage, value.progressUpdatedAt]
  const missingProgress = progressValues.every((candidate) => candidate === null)
  let progress: StoredProgress | null = null
  if (!missingProgress) {
    if (
      value.locatorSchemaVersion !== LOCATOR_SCHEMA_VERSION || value.locatorFormat !== book.format ||
      typeof value.locatorJson !== 'string' || typeof value.percentage !== 'number' ||
      !Number.isFinite(value.percentage) || value.percentage < 0 || value.percentage > 100 ||
      !isNullableIsoTimestamp(value.progressUpdatedAt)
    ) return corrupt()
    const locator = parseLocator(value.locatorJson, value.contentLength)
    if (locator.format !== value.locatorFormat) return corrupt()
    if (locator.format === 'txt' && calculatePercentage(locator.offset, value.contentLength) !== value.percentage) return corrupt()
    progress = { locator, percentage: value.percentage, updatedAt: value.progressUpdatedAt }
  }
  return {
    book,
    importedTitle: value.importedTitle,
    importedAuthor: value.importedAuthor,
    importedDescription: value.importedDescription,
    originalFileName: value.originalFileName,
    originalPath: value.originalPath,
    contentLength: value.contentLength,
    progress,
  }
}

function validateStoredBook(value: CreateStoredBookInput): void {
  if (
    !isRecord(value) || !hasExactKeys(value, new Set([
      'book', 'importedTitle', 'importedAuthor', 'importedDescription', 'originalFileName', 'originalPath',
      'contentLength', 'progress',
    ])) || !isValidBookRecord(value.book) || typeof value.importedTitle !== 'string' ||
    value.importedTitle.trim().length === 0 || value.importedTitle.length > 1000 ||
    !isNullableString(value.importedAuthor) || (value.importedAuthor !== null && value.importedAuthor.length > 1000) ||
    !isNullableString(value.importedDescription) || (value.importedDescription !== null && value.importedDescription.length > 100000) ||
    typeof value.originalFileName !== 'string' || value.originalFileName.length === 0 || value.originalFileName.length > 1000 ||
    !isNullableString(value.originalPath) || (value.originalPath !== null && (value.originalPath.length === 0 || value.originalPath.length > 32767)) ||
    !Number.isSafeInteger(value.contentLength) || value.contentLength < 0
  ) throw new AppError('INVALID_REQUEST', '书籍数据无效。')
  if (value.progress !== null) {
    if (!isRecord(value.progress) || !hasExactKeys(value.progress, new Set(['locator', 'percentage', 'updatedAt']))) {
      throw new AppError('INVALID_REQUEST', '阅读位置无效。')
    }
    const { locator, percentage, updatedAt } = value.progress
    const validLocator = isTxtLocatorWithinBounds(locator, value.contentLength) || isEpubLocator(locator) || isPdfLocator(locator)
    if (
      !validLocator || locator.format !== value.book.format || !Number.isFinite(percentage) ||
      percentage < 0 || percentage > 100 || !isNullableIsoTimestamp(updatedAt) ||
      (locator.format === 'txt' && calculatePercentage(locator.offset, value.contentLength) !== percentage)
    ) throw new AppError('INVALID_REQUEST', '阅读位置无效。')
  }
}

function validateLocator(value: unknown, contentLength: number, format: BookRecord['format']): asserts value is Locator {
  const valid = isTxtLocatorWithinBounds(value, contentLength) || isEpubLocator(value) || isPdfLocator(value)
  if (!valid || value.format !== format) throw new AppError('INVALID_REQUEST', '阅读位置无效。')
}

function toLegacyBook(stored: StoredBook): Book {
  if (stored.book.format === 'epub' || stored.book.format === 'pdf') {
    const locator = stored.progress?.locator
    if (locator !== undefined && locator !== null && locator.format !== stored.book.format) throw new StorageError('CORRUPT')
    return {
      id: stored.book.id,
      format: stored.book.format,
      title: stored.book.title,
      author: stored.book.author,
      description: stored.book.description,
      originalFileName: stored.originalFileName,
      originalPath: stored.originalPath ?? '',
      sourceEncoding: 'utf-8',
      contentHash: stored.book.contentHash,
      contentLength: stored.contentLength,
      importedAt: stored.book.importedAt,
      lastReadAt: stored.book.lastReadAt,
      progress: {
        anchorOffset: 0,
        percentage: stored.progress?.percentage ?? 0,
        updatedAt: stored.progress?.updatedAt ?? null,
        ...(locator ? { locator } : {}),
      },
    }
  }
  if (stored.book.format !== 'txt') throw new StorageError('CORRUPT')
  const sourceEncoding = stored.book.sourceEncoding
  if (!isSourceEncoding(sourceEncoding)) throw new StorageError('CORRUPT')
  const locator = stored.progress?.locator
  if (locator !== undefined && locator !== null && locator.format !== 'txt') throw new StorageError('CORRUPT')
  return {
    id: stored.book.id,
    title: stored.book.title,
    originalFileName: stored.originalFileName,
    originalPath: stored.originalPath ?? '',
    sourceEncoding,
    contentHash: stored.book.contentHash,
    contentLength: stored.contentLength,
    importedAt: stored.book.importedAt,
    lastReadAt: stored.book.lastReadAt,
    progress: {
      anchorOffset: locator?.offset ?? 0,
      percentage: stored.progress?.percentage ?? 0,
      updatedAt: stored.progress?.updatedAt ?? null,
      ...(locator?.quote ? { locator } : {}),
    },
  }
}

function bookStatus(book: Book): BookRecord['status'] {
  return initialBookStatus(book.progress.anchorOffset, book.progress.percentage, book.lastReadAt)
}

function legacyCreateInput(book: Book): CreateStoredBookInput {
  if (book.format === 'epub' || book.format === 'pdf') {
    const locator: Locator = book.progress.locator && book.progress.locator.format === book.format
      ? book.progress.locator
      : book.format === 'epub'
        ? { schemaVersion: LOCATOR_SCHEMA_VERSION, format: 'epub', cfi: 'epubcfi(/6/2!/4)', spineIndex: 0 }
        : { schemaVersion: LOCATOR_SCHEMA_VERSION, format: 'pdf', pageIndex: 0 }
    return {
      book: {
        id: book.id,
        format: book.format,
        title: book.title,
        author: book.author ?? null,
        description: book.description ?? null,
        contentHash: book.contentHash,
        sourceEncoding: null,
        coverAssetId: null,
        status: bookStatus(book),
        importedAt: book.importedAt,
        lastReadAt: book.lastReadAt,
        deletedAt: null,
      },
      importedTitle: book.title,
      importedAuthor: book.author ?? null,
      importedDescription: book.description ?? null,
      originalFileName: book.originalFileName,
      originalPath: book.originalPath,
      contentLength: book.contentLength,
      progress: { locator, percentage: book.progress.percentage, updatedAt: book.progress.updatedAt },
    }
  }
  const locator: Locator = { schemaVersion: LOCATOR_SCHEMA_VERSION, format: 'txt', offset: book.progress.anchorOffset }
  return {
    book: {
      id: book.id,
      format: 'txt',
      title: book.title,
      author: null,
      description: null,
      contentHash: book.contentHash,
      sourceEncoding: book.sourceEncoding,
      coverAssetId: null,
      status: bookStatus(book),
      importedAt: book.importedAt,
      lastReadAt: book.lastReadAt,
      deletedAt: null,
    },
    importedTitle: book.title,
    importedAuthor: null,
    importedDescription: null,
    originalFileName: book.originalFileName,
    originalPath: book.originalPath,
    contentLength: book.contentLength,
    progress: { locator, percentage: calculatePercentage(locator.offset, book.contentLength), updatedAt: book.progress.updatedAt },
  }
}

function insertStoredBook(database: DatabaseSync, input: CreateStoredBookInput): void {
  if (database.prepare('SELECT 1 FROM books WHERE content_hash = ?').get(input.book.contentHash)) {
    throw new AppError('DUPLICATE_BOOK', '这本书已经在书架中了。')
  }
  database.prepare(`INSERT INTO books (
    id, format, title, author, description, imported_title, imported_author, imported_description,
    content_hash, source_encoding, original_file_name, original_path, content_length, cover_asset_id,
    status, imported_at, last_read_at, deleted_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(
      input.book.id, input.book.format, input.book.title, input.book.author, input.book.description,
      input.importedTitle, input.importedAuthor, input.importedDescription, input.book.contentHash,
      input.book.sourceEncoding, input.originalFileName, input.originalPath, input.contentLength,
      input.book.coverAssetId, input.book.status, input.book.importedAt, input.book.lastReadAt,
      input.book.deletedAt,
    )
  if (input.progress) {
    database.prepare('INSERT INTO reading_progress VALUES (?, ?, ?, ?, ?, ?)').run(
      input.book.id, input.progress.locator.schemaVersion, input.progress.locator.format,
      JSON.stringify(input.progress.locator), input.progress.percentage, input.progress.updatedAt,
    )
  }
}

function readMetadata(db: DatabaseSync, bookId: string): BookMetadataSnapshot {
  const row = db.prepare(`${BOOK_SELECT} WHERE b.id = ? AND b.deleted_at IS NULL`).get(bookId)
  if (!row) throw new AppError('BOOK_NOT_FOUND', '这本书已不在书架中。')
  const { book, importedTitle, importedAuthor, importedDescription } = parseBookRow(row)
  return {
    current: { title: book.title, author: book.author, description: book.description },
    imported: { title: importedTitle, author: importedAuthor, description: importedDescription },
  }
}

export class SqliteBookRepository {
  constructor(private readonly connection: DatabaseConnection, private readonly now: () => string = () => new Date().toISOString()) {}

  trashPage(request: PageRequest): PageResponse<TrashBook> {
    if (!isTrashPageRequest(request)) throw new AppError('INVALID_REQUEST', '回收站分页参数无效。')
    const { cursor, pageSize } = request
    return this.connection.run(db => {
      const rows = db.prepare(`SELECT id, title, author, deleted_at AS deletedAt FROM books
        WHERE deleted_at IS NOT NULL ${cursor ? 'AND (deleted_at, id) < (?, ?)' : ''}
        ORDER BY deleted_at DESC, id DESC LIMIT ?`).all(...(cursor?.split('|') ?? []), pageSize + 1)
      const items = rows.slice(0, pageSize).map(({ id, title, author, deletedAt }) => {
        if (typeof id !== 'string' || typeof title !== 'string' ||
          !(author === null || typeof author === 'string') || !isIsoTimestamp(deletedAt)) return corrupt()
        return { id, title, author, deletedAt }
      })
      const last = items.at(-1)
      return { items, nextCursor: last && rows.length > pageSize ? `${last.deletedAt}|${last.id}` : null }
    })
  }

  shelfPage({ cursor, pageSize }: PageRequest): PageResponse<ShelfBook> {
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) {
      throw new AppError('INVALID_REQUEST', '书架分页大小无效。')
    }
    return this.connection.run(db => {
      const rows = db.prepare(`SELECT b.id,b.title,b.author,b.cover_asset_id AS coverAssetId,b.status,b.imported_at AS importedAt,b.last_read_at AS lastReadAt,
        coalesce(p.percentage,0) AS percentage,
        (SELECT json_group_array(tag_id) FROM (SELECT tag_id FROM book_tags WHERE book_id=b.id ORDER BY tag_id LIMIT ${MAX_BOOK_TAGS + 1})) AS tags
        FROM books b LEFT JOIN reading_progress p ON p.book_id=b.id
        WHERE b.deleted_at IS NULL AND b.id > ? ORDER BY b.id LIMIT ?`).all(cursor ?? '', pageSize + 1)
      const items = rows.slice(0, pageSize).map(({ id, title, author, coverAssetId, status, importedAt, lastReadAt, percentage, tags }) => {
        const tagIds: string[] = JSON.parse(String(tags))
        if (typeof id !== 'string' || typeof title !== 'string' || !(author === null || typeof author === 'string') ||
          !isBookStatus(status) || !isIsoTimestamp(importedAt) || !isNullableIsoTimestamp(lastReadAt) ||
          typeof percentage !== 'number' || tagIds.length > MAX_BOOK_TAGS) return corrupt()
        return { id, title, author, status, importedAt, lastReadAt, percentage, tagIds,
          ...(typeof coverAssetId === 'string' ? { coverAssetId } : {}) }
      })
      return { items, nextCursor: rows.length > pageSize ? items.at(-1)!.id : null }
    })
  }

  async listIndexBookIds(afterId: string | null, limit: number): Promise<readonly string[]> {
    validateIndexBookPage(afterId, limit)
    return this.connection.run((database) => Object.freeze(database.prepare(
      'SELECT id FROM books WHERE id > ? ORDER BY id LIMIT ?').all(afterId ?? '', limit).map((row) => {
        if (typeof row.id !== 'string') return corrupt()
        return row.id
      })))
  }

  getIndexFactSnapshot(bookId: string): IndexFactSnapshot {
    return this.connection.run((database) => {
      const row = database.prepare('SELECT id,format,title,content_hash,content_length,deleted_at FROM books WHERE id=?').get(bookId)
      if (!row) throw new AppError('BOOK_NOT_FOUND', '这本书已不在书架中。')
      return createIndexFactSnapshot({ id: row.id, format: row.format, title: row.title, contentHash: row.content_hash,
        contentLength: row.content_length, deletedAt: row.deleted_at })
    })
  }

  async getSearchSnapshot(bookId: string): Promise<SearchFactSnapshot> {
    return this.connection.run((database) => {
      // One SQL statement gives a consistent, bounded summary even for soft-deleted/non-TXT books.
      const row = database.prepare(`SELECT b.id, b.format, b.content_hash, b.status, b.deleted_at, b.content_length,
        (SELECT json_group_array(tag_id) FROM (SELECT tag_id FROM book_tags WHERE book_id=b.id ORDER BY tag_id LIMIT ${MAX_BOOK_TAGS + 1})) AS tags
        FROM books b WHERE b.id=?`).get(bookId)
      if (!row) throw new AppError('BOOK_NOT_FOUND', '这本书已不在书架中。')
      let tags: unknown
      try { tags = JSON.parse(typeof row.tags === 'string' ? row.tags : '') } catch { return corrupt() }
      const book = { id: row.id, contentHash: row.content_hash, format: row.format, status: row.status,
        deletedAt: row.deleted_at, tagIds: tags } as SearchBookFacts
      try { validateSearchBookFacts(book) } catch { return corrupt() }
      if (typeof row.content_length !== 'number' || !Number.isSafeInteger(row.content_length) || row.content_length < 0) return corrupt()
      return Object.freeze({ contentLength: row.content_length, book: Object.freeze({ ...book, tagIds: Object.freeze([...book.tagIds]) }) })
    })
  }

  async list(includeDeleted = false): Promise<StoredBook[]> {
    return this.connection.run((database) => {
      const where = includeDeleted ? '' : ' WHERE b.deleted_at IS NULL'
      const rows = database.prepare(`${BOOK_SELECT}${where} ORDER BY b.last_read_at DESC, b.imported_at DESC, b.id`).all()
      return rows.map(parseBookRow)
    })
  }

  async get(bookId: string, includeDeleted = false): Promise<StoredBook> {
    return this.connection.run((database) => {
      const deleted = includeDeleted ? '' : ' AND b.deleted_at IS NULL'
      const row = database.prepare(`${BOOK_SELECT} WHERE b.id = ?${deleted}`).get(bookId)
      if (row === undefined) throw new AppError('BOOK_NOT_FOUND', '这本书已不在书架中。')
      return parseBookRow(row)
    })
  }

  async findByHash(contentHash: string): Promise<StoredBook | null> {
    return this.connection.run((database) => {
      const row = database.prepare(`${BOOK_SELECT} WHERE b.content_hash = ?`).get(contentHash)
      return row === undefined ? null : parseBookRow(row)
    })
  }

  async create(input: CreateStoredBookInput): Promise<StoredBook> {
    validateStoredBook(input)
    this.connection.transaction((database) => insertStoredBook(database, input))
    return this.get(input.book.id, true)
  }

  async restoreIfMissing(input: CreateStoredBookInput): Promise<void> {
    validateStoredBook(input)
    this.connection.transaction((database) => {
      if (database.prepare('SELECT 1 FROM books WHERE id = ?').get(input.book.id)) return
      insertStoredBook(database, input)
    })
  }

  setStatus(bookId: string, status: BookStatus): BookStatus {
    if (!isBookStatus(status)) throw new AppError('INVALID_REQUEST', '阅读状态无效。')
    const changed = this.connection.run(db => db.prepare('UPDATE books SET status = ? WHERE id = ? AND deleted_at IS NULL')
      .run(status, bookId).changes)
    if (!changed) throw new AppError('BOOK_NOT_FOUND', '这本书已不在书架中。')
    return status
  }

  metadata(bookId: string) {
    return this.connection.run(db => readMetadata(db, bookId))
  }

  readAuthor(bookId: string): string | null {
    return this.connection.run(db => {
      const row = db.prepare('SELECT author FROM books WHERE id = ?').get(bookId)
      if (!row) throw new AppError('BOOK_NOT_FOUND', '这本书已不在书架中。')
      if (row.author !== null && typeof row.author !== 'string') return corrupt()
      return row.author
    })
  }

  setMetadata(bookId: string, metadata: BookMetadata | null) {
    return this.connection.transaction(db => {
      const { title, author, description } = metadata ?? readMetadata(db, bookId).imported
      db.prepare('UPDATE books SET title=?,author=?,description=? WHERE id=? AND deleted_at IS NULL')
        .run(title, author, description, bookId)
      return readMetadata(db, bookId)
    })
  }

  async update(record: BookRecord): Promise<BookRecord> {
    if (!isValidBookRecord(record)) {
      throw new AppError('INVALID_REQUEST', '书籍数据无效。')
    }
    this.connection.transaction((database) => {
      const current = database.prepare('SELECT content_hash AS contentHash FROM books WHERE id = ?').get(record.id) as { contentHash: string } | undefined
      if (current === undefined) throw new AppError('BOOK_NOT_FOUND', '这本书已不在书架中。')
      if (current.contentHash !== record.contentHash && database.prepare('SELECT 1 FROM books WHERE content_hash = ?').get(record.contentHash)) {
        throw new AppError('DUPLICATE_BOOK', '这本书已经在书架中了。')
      }
      database.prepare(`UPDATE books SET
        format = ?, title = ?, author = ?, description = ?, content_hash = ?, source_encoding = ?,
        cover_asset_id = ?, status = ?, imported_at = ?, last_read_at = ?, deleted_at = ? WHERE id = ?`)
        .run(
          record.format, record.title, record.author, record.description, record.contentHash,
          record.sourceEncoding, record.coverAssetId, record.status, record.importedAt, record.lastReadAt,
          record.deletedAt, record.id,
        )
    })
    return (await this.get(record.id, true)).book
  }

  async updateProgress(bookId: string, locator: Locator, percentage: number): Promise<StoredBook> {
    const timestamp = this.now()
    if (!isIsoTimestamp(timestamp)) throw new StorageError('FAILED')
    this.connection.transaction((database) => {
      const row = database.prepare(`${BOOK_SELECT} WHERE b.id = ? AND b.deleted_at IS NULL`).get(bookId)
      if (row === undefined) throw new AppError('BOOK_NOT_FOUND', '这本书已不在书架中。')
      const current = parseBookRow(row)
      validateLocator(locator, current.contentLength, current.book.format)
      const safePercentage = locator.format === 'txt' ? calculatePercentage(locator.offset, current.contentLength) : percentage
      if (!Number.isFinite(safePercentage) || safePercentage < 0 || safePercentage > 100) {
        throw new AppError('INVALID_REQUEST', '阅读进度无效。')
      }
      const changed = database.prepare('UPDATE books SET last_read_at = ? WHERE id = ?').run(timestamp, bookId).changes
      if (changed === 0) throw new AppError('BOOK_NOT_FOUND', '这本书已不在书架中。')
      database.prepare(`INSERT INTO reading_progress (
        book_id, locator_schema_version, locator_format, locator_json, percentage, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(book_id) DO UPDATE SET
        locator_schema_version = excluded.locator_schema_version,
        locator_format = excluded.locator_format,
        locator_json = excluded.locator_json,
        percentage = excluded.percentage,
        updated_at = excluded.updated_at`).run(
          bookId, locator.schemaVersion, locator.format, JSON.stringify(locator), safePercentage, timestamp,
        )
    })
    return this.get(bookId, true)
  }

  async softDelete(bookId: string): Promise<BookRecord & { deletedAt: string }> {
    const timestamp = this.now()
    if (!isIsoTimestamp(timestamp)) throw new StorageError('FAILED')
    return this.connection.transaction((database) => {
      database.prepare('UPDATE books SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL').run(timestamp, bookId)
      const row = database.prepare(`${BOOK_SELECT} WHERE b.id = ?`).get(bookId)
      if (!row) throw new AppError('BOOK_NOT_FOUND', '这本书已不在书架中。')
      const { book } = parseBookRow(row)
      const { deletedAt } = book
      if (!deletedAt) throw new StorageError('FAILED')
      return { ...book, deletedAt }
    })
  }

  async restoreDeleted(bookId: string): Promise<BookRecord> {
    return this.restoreFromTrash(bookId)
  }

  restoreFromTrash(bookId: string, expectedDeletedAt?: string): BookRecord {
    return this.connection.transaction<BookRecord>(db => {
      const row = db.prepare(`${BOOK_SELECT} WHERE b.id = ? AND b.deleted_at IS NOT NULL`).get(bookId)
      if (!row) throw new AppError('BOOK_NOT_FOUND', '这本书已不在回收站中。')
      const { book } = parseBookRow(row)
      if (expectedDeletedAt !== undefined && book.deletedAt !== expectedDeletedAt) {
        throw new AppError('INVALID_REQUEST', '删除时间已变更，请刷新回收站。')
      }
      if (db.prepare('SELECT 1 FROM books WHERE content_hash = ? AND deleted_at IS NULL').get(book.contentHash)) {
        throw new AppError('DUPLICATE_BOOK', '书架中已有相同内容的书籍。')
      }
      const changed = db.prepare('UPDATE books SET deleted_at = NULL WHERE id = ?').run(bookId)
      if (changed.changes !== 1) throw new StorageError('FAILED')
      return { ...book, deletedAt: null }
    })
  }

  exists(bookId: string): boolean {
    return this.connection.run(db => db.prepare('SELECT 1 FROM books WHERE id = ?').get(bookId) !== undefined)
  }

  getTrashPurgeTarget(bookId: string, expectedDeletedAt: string): { bookId: string; deletedAt: string; coverFiles: string[] } {
    return this.connection.run(db => {
      const row = db.prepare('SELECT deleted_at AS deletedAt FROM books WHERE id = ? AND deleted_at IS NOT NULL').get(bookId)
      if (!row) throw new AppError('BOOK_NOT_FOUND', '这本书已不在回收站中。')
      if (!isIsoTimestamp(row.deletedAt)) return corrupt()
      if (row.deletedAt !== expectedDeletedAt) throw new AppError('INVALID_REQUEST', '删除时间已变更，请刷新回收站。')
      const assets = db.prepare(`SELECT relative_path AS relativePath FROM assets
        WHERE book_id = ? AND kind IN ('cover', 'thumbnail') ORDER BY id`).all(bookId)
      const coverFiles: string[] = []
      for (const asset of assets) {
        if (typeof asset.relativePath !== 'string') return corrupt()
        if (asset.relativePath.startsWith('covers/')) coverFiles.push(asset.relativePath)
      }
      return { bookId, deletedAt: row.deletedAt, coverFiles }
    })
  }

  purgeTrashed(bookId: string, expectedDeletedAt: string): { bookId: string; deletedAt: string } {
    return this.connection.transaction(db => {
      const row = db.prepare('SELECT deleted_at AS deletedAt FROM books WHERE id = ? AND deleted_at IS NOT NULL').get(bookId)
      if (!row) throw new AppError('BOOK_NOT_FOUND', '这本书已不在回收站中。')
      if (!isIsoTimestamp(row.deletedAt)) return corrupt()
      if (row.deletedAt !== expectedDeletedAt) throw new AppError('INVALID_REQUEST', '删除时间已变更，请刷新回收站。')
      const changed = db.prepare('DELETE FROM books WHERE id = ? AND deleted_at = ?').run(bookId, expectedDeletedAt)
      if (changed.changes !== 1) throw new StorageError('FAILED')
      return { bookId, deletedAt: expectedDeletedAt }
    })
  }

  async permanentlyDelete(bookId: string): Promise<StoredBook> {
    let stored: StoredBook | null = null
    this.connection.transaction((database) => {
      const row = database.prepare(`${BOOK_SELECT} WHERE b.id = ?`).get(bookId)
      if (row === undefined) throw new AppError('BOOK_NOT_FOUND', '这本书已不在书架中。')
      stored = parseBookRow(row)
      database.prepare('DELETE FROM books WHERE id = ?').run(bookId)
    })
    if (stored === null) throw new StorageError('FAILED')
    return stored
  }

  async discardImport(book: Book): Promise<boolean> {
    return this.connection.transaction((database) => {
      const row = database.prepare(`${BOOK_SELECT} WHERE b.id = ?`).get(book.id)
      if (row === undefined) return true
      const stored = parseBookRow(row)
      const expectedFormat = book.format ?? 'txt'
      if (stored.book.format !== expectedFormat || stored.book.deletedAt !== null ||
        stored.book.author !== (book.author ?? null) || stored.book.description !== (book.description ?? null) ||
        stored.book.coverAssetId !== null || stored.book.status !== bookStatus(book) ||
        stored.importedTitle !== book.title || stored.importedAuthor !== (book.author ?? null) ||
        stored.importedDescription !== (book.description ?? null) ||
        !matchesPendingImport(toLegacyBook(stored), book)) return false
      database.prepare('DELETE FROM books WHERE id = ?').run(book.id)
      return true
    })
  }
}

export class SqliteLibraryRepository implements LibraryRepositoryContract {
  readonly importBackend = 'sqlite' as const
  constructor(private readonly books: SqliteBookRepository) {}

  async list(): Promise<Book[]> { return sortBooksByRecent((await this.books.list()).map(toLegacyBook)) }
  async get(bookId: string): Promise<Book> { return toLegacyBook(await this.books.get(bookId)) }
  async getSearchSnapshot(bookId: string): Promise<SearchFactSnapshot> { return this.books.getSearchSnapshot(bookId) }
  getIndexFactSnapshot(bookId: string): IndexFactSnapshot { return this.books.getIndexFactSnapshot(bookId) }
  listIndexBookIds(afterId: string | null, limit: number): Promise<readonly string[]> { return this.books.listIndexBookIds(afterId, limit) }
  async getForImportRecovery(bookId: string): Promise<Book> { return toLegacyBook(await this.books.get(bookId, true)) }
  async findByHash(contentHash: string): Promise<Book | null> {
    const value = await this.books.findByHash(contentHash)
    return value === null ? null : toLegacyBook(value)
  }
  async add(book: Book): Promise<Book> { return toLegacyBook(await this.books.create(legacyCreateInput(book))) }
  async moveToTrash(bookId: string) {
    const { id, deletedAt } = await this.books.softDelete(bookId)
    return { bookId: id, deletedAt }
  }
  async remove(bookId: string): Promise<Book> { return toLegacyBook(await this.books.permanentlyDelete(bookId)) }
  async discardImport(book: Book): Promise<boolean> { return this.books.discardImport(book) }
  async restore(book: Book): Promise<void> {
    await this.books.restoreIfMissing(legacyCreateInput(book))
  }
  async updateProgress(bookId: string, anchorOffset: number, incomingLocator?: Locator, incomingPercentage?: number): Promise<Book> {
    const current = await this.books.get(bookId)
    if (current.book.format === 'epub') {
      if (!incomingLocator || !isEpubLocator(incomingLocator)) throw new AppError('INVALID_REQUEST', '阅读位置无效。')
      const pct = typeof incomingPercentage === 'number' && Number.isFinite(incomingPercentage)
        ? Math.min(100, Math.max(0, Math.round(incomingPercentage * 100) / 100))
        : 0
      return toLegacyBook(await this.books.updateProgress(bookId, incomingLocator, pct))
    }
    if (current.book.format === 'pdf') {
      if (!incomingLocator || !isPdfLocator(incomingLocator)) throw new AppError('INVALID_REQUEST', '阅读位置无效。')
      const pct = typeof incomingPercentage === 'number' && Number.isFinite(incomingPercentage)
        ? Math.min(100, Math.max(0, Math.round(incomingPercentage * 100) / 100))
        : 0
      return toLegacyBook(await this.books.updateProgress(bookId, incomingLocator, pct))
    }
    const safeOffset = Math.min(current.contentLength, Math.max(0, Math.round(anchorOffset)))
    const quote = incomingLocator?.format === 'txt' ? incomingLocator.quote : undefined
    const locator: Locator = {
      schemaVersion: LOCATOR_SCHEMA_VERSION,
      format: 'txt',
      offset: safeOffset,
      ...(quote ? { quote } : {}),
    }
    return toLegacyBook(await this.books.updateProgress(bookId, locator, calculatePercentage(safeOffset, current.contentLength)))
  }
}

function readUpdateCheck(database: DatabaseSync): UpdateSettings {
  const row = database.prepare('SELECT update_check_on_startup AS enabled FROM reader_settings WHERE id = 1').get() as { enabled?: number | bigint } | undefined
  if (!row) return DEFAULT_UPDATE_SETTINGS
  const enabled = Number(row.enabled)
  return enabled === 0 || enabled === 1 ? { checkOnStartup: enabled === 1 } : DEFAULT_UPDATE_SETTINGS
}

function parseSettingsRow(value: unknown): ReaderSettingsRecord {
  if (!isRecord(value) || !hasExactKeys(value, SETTINGS_ROW_KEYS)) return corrupt()
  if (
    value.schemaVersion !== 1 || !['system', 'light', 'eye-care', 'dark'].includes(value.theme as string) ||
    !isReaderTypography(value) ||
    (value.readingMode !== 'scroll' && value.readingMode !== 'paged') ||
    !isLanguageMode(value.language) || !isIsoTimestamp(value.updatedAt)
  ) return corrupt()
  return value as unknown as ReaderSettingsRecord
}

function validateSettingsRecord(value: ReaderSettingsRecord): void {
  if (!isRecord(value) || !hasExactKeys(value, SETTINGS_ROW_KEYS)) {
    throw new AppError('INVALID_REQUEST', '阅读设置无效。')
  }
  try {
    parseSettingsRow(value)
  } catch {
    throw new AppError('INVALID_REQUEST', '阅读设置无效。')
  }
}

function saveSettingsRecord(database: DatabaseSync, settings: ReaderSettingsRecord): void {
  if (hasLanguageColumn(database)) {
    database.prepare(`INSERT INTO reader_settings (
      id, schema_version, theme, font_family, font_size, line_height, paragraph_spacing,
      content_width, text_align, reading_mode, language, updated_at
    ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      schema_version = excluded.schema_version, theme = excluded.theme, font_family = excluded.font_family,
      font_size = excluded.font_size, line_height = excluded.line_height,
      paragraph_spacing = excluded.paragraph_spacing, content_width = excluded.content_width,
      text_align = excluded.text_align, reading_mode = excluded.reading_mode, language = excluded.language,
      updated_at = excluded.updated_at`)
      .run(
        settings.schemaVersion, settings.theme, settings.fontFamily, settings.fontSize, settings.lineHeight,
        settings.paragraphSpacing, settings.contentWidth, settings.textAlign, settings.readingMode,
        settings.language, settings.updatedAt,
      )
    return
  }
  database.prepare(`INSERT INTO reader_settings (
    id, schema_version, theme, font_family, font_size, line_height, paragraph_spacing,
    content_width, text_align, reading_mode, updated_at
  ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    schema_version = excluded.schema_version, theme = excluded.theme, font_family = excluded.font_family,
    font_size = excluded.font_size, line_height = excluded.line_height,
    paragraph_spacing = excluded.paragraph_spacing, content_width = excluded.content_width,
    text_align = excluded.text_align, reading_mode = excluded.reading_mode, updated_at = excluded.updated_at`)
    .run(
      settings.schemaVersion, settings.theme, settings.fontFamily, settings.fontSize, settings.lineHeight,
      settings.paragraphSpacing, settings.contentWidth, settings.textAlign, settings.readingMode,
      settings.updatedAt,
    )
}

export class SqliteReaderSettingsRepository implements SettingsRepositoryContract {
  constructor(private readonly connection: DatabaseConnection, private readonly now: () => string = () => new Date().toISOString()) {}

  async getRecord(): Promise<ReaderSettingsRecord> {
    return this.connection.run((database) => {
      const row = selectSettingsRow(database)
      const timestamp = this.now()
      if (row === undefined) {
        if (!isIsoTimestamp(timestamp)) throw new StorageError('FAILED')
        return { ...DEFAULT_READER_SETTINGS_RECORD, updatedAt: timestamp }
      }
      return parseSettingsRow(row)
    })
  }

  async updateRecord(settings: ReaderSettingsRecord): Promise<ReaderSettingsRecord> {
    validateSettingsRecord(settings)
    this.connection.run((database) => saveSettingsRecord(database, settings))
    return this.getRecord()
  }

  async readUpdateSettings(): Promise<UpdateSettings> {
    return this.connection.run((database) => readUpdateCheck(database))
  }

  async saveUpdateSettings(settings: UpdateSettings): Promise<UpdateSettings> {
    if (!isUpdateSettings(settings)) throw new AppError('INVALID_REQUEST', '更新设置无效。')
    const timestamp = this.now()
    if (!isIsoTimestamp(timestamp)) throw new StorageError('FAILED')
    this.connection.transaction((database) => {
      if (database.prepare('SELECT id FROM reader_settings WHERE id = 1').get() === undefined) {
        saveSettingsRecord(database, { ...DEFAULT_READER_SETTINGS_RECORD, updatedAt: timestamp })
      }
      const saved = database.prepare('UPDATE reader_settings SET update_check_on_startup = ? WHERE id = 1')
        .run(settings.checkOnStartup ? 1 : 0)
      if (saved.changes !== 1) throw new StorageError('FAILED')
    })
    return { checkOnStartup: settings.checkOnStartup }
  }

  async get(): Promise<ReaderSettings> { return toReaderSettings(await this.getRecord()) }
  async update(settings: ReaderSettingsUpdate): Promise<ReaderSettings> {
    const timestamp = this.now()
    if (!isIsoTimestamp(timestamp)) throw new StorageError('FAILED')
    return this.connection.transaction((database) => {
      const row = selectSettingsRow(database)
      const current = row === undefined ? { ...DEFAULT_READER_SETTINGS_RECORD, updatedAt: timestamp } : parseSettingsRow(row)
      const settingsResult = applyReaderSettingsUpdate(toReaderSettings(current), settings)
      const { themeMode, readingMode, language, ...typography } = settingsResult
      const updated = {
        ...current,
        ...typography,
        theme: toStoredTheme(themeMode),
        readingMode,
        language,
        updatedAt: timestamp,
      }
      saveSettingsRecord(database, updated)
      return settingsResult
    })
  }

  async getBookPreferences(bookId: string): Promise<BookPreferencesOverride | null> {
    return this.connection.run((database) => {
      const row = database.prepare(
        'SELECT bp.preferences_json AS preferencesJson FROM book_preferences bp JOIN books b ON b.id = bp.book_id WHERE bp.book_id = ? AND b.deleted_at IS NULL',
      ).get(bookId) as { preferencesJson?: unknown } | undefined
      if (!row) return null
      if (typeof row.preferencesJson !== 'string') return corrupt()
      let parsed: unknown
      try { parsed = JSON.parse(row.preferencesJson) as unknown } catch { return corrupt() }
      if (!isBookPreferencesOverride(parsed)) return corrupt()
      return hasBookPreferencesOverride(parsed) ? parsed : null
    })
  }

  async updateBookPreferences(bookId: string, patch: BookPreferencesOverride | null): Promise<BookPreferencesOverride | null> {
    if (patch !== null && !isBookPreferencesOverride(patch)) {
      throw new AppError('INVALID_REQUEST', '单书阅读偏好无效。')
    }
    const timestamp = this.now()
    if (!isIsoTimestamp(timestamp)) throw new StorageError('FAILED')
    return this.connection.transaction((database) => {
      const book = database.prepare('SELECT 1 FROM books WHERE id = ? AND deleted_at IS NULL').get(bookId)
      if (!book) throw new AppError('BOOK_NOT_FOUND', '这本书已不在书架中。')
      if (patch === null) {
        database.prepare('DELETE FROM book_preferences WHERE book_id = ?').run(bookId)
        return null
      }
      const existingRow = database.prepare('SELECT preferences_json AS preferencesJson FROM book_preferences WHERE book_id = ?').get(bookId) as { preferencesJson?: unknown } | undefined
      let current: BookPreferencesOverride | null = null
      if (existingRow) {
        if (typeof existingRow.preferencesJson !== 'string') return corrupt()
        let parsed: unknown
        try { parsed = JSON.parse(existingRow.preferencesJson) as unknown } catch { return corrupt() }
        if (!isBookPreferencesOverride(parsed)) return corrupt()
        current = parsed
      }
      const merged = mergeBookPreferencesOverride(current, patch)
      if (merged === null) {
        database.prepare('DELETE FROM book_preferences WHERE book_id = ?').run(bookId)
        return null
      }
      database.prepare(`INSERT INTO book_preferences (book_id, preferences_json, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(book_id) DO UPDATE SET
          preferences_json = excluded.preferences_json,
          updated_at = excluded.updated_at`).run(bookId, JSON.stringify(merged), timestamp)
      return merged
    })
  }
}

export interface SqliteRepositoryContext extends RepositoryContext {
  recoverRestores(profile: string): void
  readUpdateSettings(): Promise<UpdateSettings>
  saveUpdateSettings(settings: UpdateSettings): Promise<UpdateSettings>
  readonly covers: SqliteCovers
  readonly importJobs: SqliteImportJobs
  readonly readingSessions: SqliteReadingSessions
  readonly libraryOrganization: LibraryOrganizationRepositoryContract
  readonly tags: SqliteTagsRepository
  readonly encoding: SqliteEncodingRepository
  readonly books: SqliteBookRepository
  readonly readerSettings: SqliteReaderSettingsRepository
  readonly chapters: SqliteChaptersRepository
  readonly annotations: SqliteAnnotationsRepository
}

export function createSqliteRepositoryContext(
  connection: DatabaseConnection,
  now: () => string = () => new Date().toISOString(),
  options: { readonly migrate?: boolean } = {},
): SqliteRepositoryContext {
  if (options.migrate !== false) migrateDatabase(connection, DATABASE_MIGRATIONS)
  const books = new SqliteBookRepository(connection, now)
  const tags = new SqliteTagsRepository(connection, now)
  const libraryOrganization: LibraryOrganizationRepositoryContract = {
    shelfPage: request => books.shelfPage(request),
    trashPage: request => books.trashPage(request),
    restoreBook: (request, committed) => {
      books.restoreFromTrash(request.bookId, request.deletedAt)
      committed?.(request.bookId)
      return request
    },
    tagPage: request => tags.page(request),
    organize: ({ bookId, status, tagIds }, committed) => {
      const changed = connection.transaction(db => {
        const before = db.prepare('SELECT status FROM books WHERE id = ?').get(bookId)
        if (before?.status !== status) books.setStatus(bookId, status)
        const result = tags.setForBookInTransaction(db, bookId, tagIds)
        return { ids: result.ids, dirty: before?.status !== status || result.changed }
      })
      if (changed.dirty) committed?.(bookId)
      return { bookId, status, tagIds: changed.ids }
    },
    saveTag: ({ id, name }, committed) => {
      if (id === null) return tags.create(name)
      const affected = tags.affectedBooks(id, normalizeTagName(name))
      const tag = tags.rename(id, name)
      if (committed) affected.forEach(bookId => committed(bookId))
      return tag
    },
    deleteTag: ({ id }, committed) => {
      const affected = tags.affectedBooks(id, null)
      const deleted = tags.delete(id)
      if (deleted && committed) affected.forEach(bookId => committed(bookId))
      return { deleted }
    },
  }
  const readerSettings = new SqliteReaderSettingsRepository(connection, now)
  const library = new SqliteLibraryRepository(books)
  const chapters = new SqliteChaptersRepository(connection, now)
  const annotations = new SqliteAnnotationsRepository(connection, now)
  const encoding = new SqliteEncodingRepository(connection, chapters)
  return Object.freeze({ books, tags, readerSettings, chapters, annotations, encoding, libraryOrganization, library,
    recoverRestores: (profile: string) => recoverPublications(profile, connection.database),
    prepareRestore: (source: string, options: Parameters<NonNullable<RepositoryContext['prepareRestore']>>[1]) =>
      prepareRestoreSession(source, { ...options, connection }),
    saveBackup: (profile: string, target: string, version: string, check: () => void,
      options?: Parameters<NonNullable<RepositoryContext['saveBackup']>>[4]) =>
      saveBackup({ ...options, connection, userDataPath: profile, appVersion: version }, target, check),
    readingSessions: new SqliteReadingSessions(connection),
    covers: new SqliteCovers(connection, now),
    importJobs: new SqliteImportJobs(connection, now),
    settings: readerSettings,
    readUpdateSettings: () => readerSettings.readUpdateSettings(),
    saveUpdateSettings: (settings: UpdateSettings) => readerSettings.saveUpdateSettings(settings),
    close: () => connection.close() })
}
