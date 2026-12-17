import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { V1_IPC_CHANNELS, type AnnotationCreateRequest, type AnnotationRecord, type AnnotationsListRequest, type BookmarkDeleteRequest, type PageResponse } from '../../shared/ipc'
import { deserializeTxtLocator, LOCATOR_SCHEMA_VERSION, serializeTxtLocator, type TxtLocator } from '../../shared/locator'
import { isAnnotationTimestamp, isTxtBookmarkRecord, MAX_TEXT_SNIPPET_LENGTH, validateV1IpcRequest, validateV1IpcResponse } from '../../shared/validation'
import { BookmarkConflict, readBookmarkExcerpt } from '../services/bookmark-excerpt'
import { openBookCanonical } from '../services/chapters/canonical-capability'
import { AppError } from '../services/errors'
import { readBookContentFacts, readChapterSnapshot, readStoredChapters, type ChapterBookSnapshot } from './chapters-repository'
import { DatabaseConnection, StorageError } from './connection'

type BookContentFacts = ReturnType<typeof readBookContentFacts>
type BookmarkKey = Pick<AnnotationRecord, 'createdAt' | 'id'>
type BookmarkRow = Record<string, SQLOutputValue>

const BOOKMARK_SELECT = `SELECT a.id, a.book_id, a.kind, a.chapter_id, a.chapter_title,
  a.locator_schema_version, a.locator_format,
  CASE WHEN length(CAST(a.start_locator_json AS BLOB)) <= ${128 + 18 * MAX_TEXT_SNIPPET_LENGTH}
    THEN a.start_locator_json END AS start_locator_json,
  a.end_locator_json IS NULL AS has_no_end, a.note IS NULL AS has_no_note,
  CASE WHEN length(CAST(a.quote AS BLOB)) > ${3 * MAX_TEXT_SNIPPET_LENGTH} THEN 1 ELSE a.quote END AS quote,
  a.orphaned, a.created_at, a.updated_at, c.id AS owned_chapter_id
  FROM annotations a LEFT JOIN chapters c ON c.id = a.chapter_id AND c.book_id = a.book_id
  WHERE a.book_id = ? AND a.kind = 'bookmark'`
const BOOKMARK_ORDER = 'ORDER BY a.created_at DESC, a.id ASC LIMIT ?'
const BOOKMARK_CURSOR = /^bookmark\.v1\.([a-zA-Z0-9_-]{43})\.([^|]+)\|([\s\S]+)$/

function requireTxt(book: BookContentFacts): void {
  if (book.deletedAt !== null) throw new AppError('BOOK_NOT_FOUND', '这本书已不在书架中。')
  if (book.format !== 'txt') throw new AppError('UNSUPPORTED_FILE', '当前只支持 TXT 书签。')
}

export function currentChapter(db: DatabaseSync, book: ChapterBookSnapshot, anchor: number) {
  if (book.state !== 'ready') return null
  const offset = Math.min(anchor, book.contentLength - 1)
  const row = db.prepare(`SELECT sort_order FROM chapters WHERE book_id = ? AND hidden = 0
    AND json_extract(start_locator_json, '$.offset') <= ? AND json_extract(end_locator_json, '$.offset') > ?
    ORDER BY level DESC, sort_order DESC LIMIT 1`).get(book.bookId, offset, offset)
  if (!row) return null
  const chapter = readStoredChapters(db, book, Number(row.sort_order) - 1, false, 1)[0]
  if (!chapter || chapter.order !== row.sort_order) throw new StorageError('CORRUPT')
  return chapter
}

function validBookmarkId(id: unknown): id is string {
  return typeof id === 'string' && id.length <= 256 && id.trim() !== '' && !id.includes('\0') && [...id].length <= 128
}

function decodeBookmarkRow(row: BookmarkRow, book: BookContentFacts): AnnotationRecord {
  if (!validBookmarkId(row.id) || row.book_id !== book.bookId || row.kind !== 'bookmark' ||
    row.locator_schema_version !== LOCATOR_SCHEMA_VERSION || row.locator_format !== 'txt' ||
    typeof row.start_locator_json !== 'string' || row.has_no_end !== 1 || row.has_no_note !== 1 ||
    (row.quote !== null && typeof row.quote !== 'string') || typeof row.created_at !== 'string' ||
    typeof row.updated_at !== 'string' || (row.orphaned !== 0 && row.orphaned !== 1) ||
    (row.chapter_title !== null && typeof row.chapter_title !== 'string') ||
    (row.chapter_id !== null && (typeof row.chapter_id !== 'string' || row.chapter_id !== row.owned_chapter_id))) {
    throw new StorageError('CORRUPT')
  }
  let storedStart: TxtLocator
  try { storedStart = deserializeTxtLocator(row.start_locator_json) }
  catch { throw new StorageError('CORRUPT') }
  const record: AnnotationRecord = { id: row.id, kind: row.kind, bookId: row.book_id, start: storedStart, end: null,
    chapterId: row.chapter_id, chapterTitle: row.chapter_title, quote: row.quote, note: null,
    createdAt: row.created_at, updatedAt: row.updated_at,
    ...(row.orphaned === 1 || storedStart.offset > book.contentLength ? { orphaned: true } : {}) }
  if (!isTxtBookmarkRecord(record)) throw new StorageError('CORRUPT')
  return record
}

function readConflictingBookmark(db: DatabaseSync, request: AnnotationCreateRequest, start: TxtLocator,
  book: BookContentFacts): AnnotationRecord {
  const row = db.prepare(`${BOOKMARK_SELECT}
    AND a.locator_schema_version = ? AND json_extract(a.start_locator_json, '$.offset') = ?
    AND a.locator_format = 'txt'`).get(request.bookId, start.schemaVersion, start.offset)
  if (!row) throw new StorageError('CORRUPT')
  const record = decodeBookmarkRow(row, book)
  if (record.orphaned) throw new BookmarkConflict()
  if (!validateV1IpcResponse(V1_IPC_CHANNELS.annotations.create, { ok: true, value: record }, request)) {
    throw new StorageError('CORRUPT')
  }
  return record
}

function readBookmarkRows(db: DatabaseSync, bookId: string, anchor: BookmarkKey | null, limit: number): BookmarkRow[] {
  if (!anchor) return db.prepare(`${BOOKMARK_SELECT} ${BOOKMARK_ORDER}`).all(bookId, limit)

  // Each range can seek directly to its first key in the existing mixed-order index.
  const rows = db.prepare(`${BOOKMARK_SELECT} AND a.created_at = ? AND a.id > ? ${BOOKMARK_ORDER}`)
    .all(bookId, anchor.createdAt, anchor.id, limit)
  if (rows.length < limit) {
    rows.push(...db.prepare(`${BOOKMARK_SELECT} AND a.created_at < ? ${BOOKMARK_ORDER}`)
      .all(bookId, anchor.createdAt, limit - rows.length))
  }
  return rows
}

function invalidList(): never {
  throw new AppError('INVALID_REQUEST', '书签分页请求无效或游标已过期，请重新从首页加载。')
}

export class SqliteAnnotationsRepository {
  private readonly cursorSecret = randomBytes(32)

  constructor(private readonly connection: DatabaseConnection, private readonly now: () => string = () => new Date().toISOString()) {}

  private signCursor(book: BookContentFacts, { createdAt, id }: BookmarkKey): string {
    return createHmac('sha256', this.cursorSecret)
      .update(JSON.stringify(['bookmark.v1', book.bookId, book.contentHash, book.contentLength, createdAt, id]))
      .digest('base64url')
  }

  private readCursor(cursor: string | null, book: BookContentFacts): BookmarkKey | null {
    if (cursor === null) return null
    const match = BOOKMARK_CURSOR.exec(cursor)
    const [, signature, createdAt, id] = match ?? []
    if (signature === undefined || !isAnnotationTimestamp(createdAt) || !validBookmarkId(id)) return invalidList()
    const anchor = { createdAt, id }
    if (!timingSafeEqual(Buffer.from(signature), Buffer.from(this.signCursor(book, anchor)))) return invalidList()
    return anchor
  }

  async list(request: AnnotationsListRequest): Promise<PageResponse<AnnotationRecord>> {
    if (!validateV1IpcRequest(V1_IPC_CHANNELS.annotations.list, request)) return invalidList()
    const { bookId, cursor, pageSize } = request
    return this.connection.transaction((db) => {
      const book = readBookContentFacts(db, bookId)
      requireTxt(book)
      const anchor = this.readCursor(cursor, book)
      const records = readBookmarkRows(db, bookId, anchor, pageSize + 1).map((row) => decodeBookmarkRow(row, book))
      const items = records.slice(0, pageSize)
      const last = items.at(-1)
      const nextCursor = last && records.length > pageSize
        ? `bookmark.v1.${this.signCursor(book, last)}.${last.createdAt}|${last.id}`
        : null
      return { items, nextCursor }
    }, 'deferred')
  }

  deleteBookmark({ annotationId, bookId }: BookmarkDeleteRequest): boolean {
    return this.connection.run((db) => {
      const { changes } = db.prepare(`DELETE FROM annotations
        WHERE id = ? AND book_id = ? AND kind = 'bookmark'
          AND EXISTS (SELECT 1 FROM books WHERE books.id = annotations.book_id
            AND books.deleted_at IS NULL AND books.format = 'txt')`).run(annotationId, bookId)
      return changes === 1
    })
  }

  async create(userData: string, request: AnnotationCreateRequest, assertActive: () => void): Promise<AnnotationRecord> {
    if (!validateV1IpcRequest(V1_IPC_CHANNELS.annotations.create, request) || request.kind !== 'bookmark' ||
      request.end !== null || request.note !== null) throw new AppError('INVALID_REQUEST', '书签请求无效。')
    if (request.start.format !== 'txt') throw new AppError('UNSUPPORTED_FILE', '当前只支持 TXT 书签。')
    const { bookId, start } = request
    assertActive()
    const book = this.connection.run((db) => readChapterSnapshot(db, bookId))
    requireTxt(book)
    if (request.contentHash !== undefined && request.contentHash !== book.contentHash) throw new BookmarkConflict()
    if (start.offset > book.contentLength) throw new AppError('INVALID_REQUEST', '书签超出正文范围。')
    let file: ReturnType<typeof openBookCanonical> | undefined
    try {
      const canonical = openBookCanonical(userData, bookId)
      file = canonical
      const quote = await readBookmarkExcerpt(canonical, book.contentHash, book.contentLength, start, assertActive)
      return this.connection.transaction((db) => {
        const current = readChapterSnapshot(db, bookId)
        requireTxt(current)
        if (book.contentHash !== current.contentHash || book.contentLength !== current.contentLength) throw new BookmarkConflict()
        const chapter = currentChapter(db, current, start.offset)
        const timestamp = this.now()
        const record: AnnotationRecord = { id: randomUUID(), kind: 'bookmark', bookId, start, end: null,
          chapterId: chapter?.id ?? null, chapterTitle: chapter?.title ?? null, quote, note: null,
          createdAt: timestamp, updatedAt: timestamp }
        if (!validateV1IpcResponse(V1_IPC_CHANNELS.annotations.create, { ok: true, value: record }, request)) {
          throw new StorageError('CORRUPT')
        }
        canonical.assertCurrent()
        assertActive()
        const { changes } = db.prepare(`INSERT INTO annotations
          (id, book_id, kind, chapter_id, chapter_title, locator_schema_version, locator_format, start_locator_json,
            quote, created_at, updated_at) VALUES (?, ?, 'bookmark', ?, ?, 1, 'txt', ?, ?, ?, ?)
          ON CONFLICT (book_id, locator_schema_version, json_extract(start_locator_json, '$.offset'))
            WHERE kind = 'bookmark' AND locator_format = 'txt' DO NOTHING`).run(record.id, bookId,
          chapter?.id ?? null, chapter?.title ?? null, serializeTxtLocator(start), quote, record.createdAt, record.updatedAt)
        return changes === 0 ? readConflictingBookmark(db, request, start, current) : record
      })
    } catch (error) {
      if (error instanceof AppError) throw error
      throw new StorageError('FAILED')
    } finally {
      file?.close()
    }
  }
}
