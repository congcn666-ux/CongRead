import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { V1_IPC_CHANNELS, type AnnotationCreateRequest, type AnnotationUpdateRequest, type AnnotationDeleteRequest,
  type AnnotationRecord, type AnnotationsListRequest, type BookmarkDeleteRequest, type PageResponse } from '../../shared/ipc'
import { deserializeTxtLocator, LOCATOR_SCHEMA_VERSION, serializeTxtLocator, type TxtLocator } from '../../shared/locator'
import { isAnnotationTimestamp, isTxtBookmarkRecord, isTxtMarkRecord, MAX_TEXT_SNIPPET_LENGTH,
  validateV1IpcRequest, validateV1IpcResponse } from '../../shared/validation'
import { BookmarkConflict, readAnnotationExcerpt } from '../services/bookmark-excerpt'
import { openBookCanonical } from '../services/chapters/canonical-capability'
import { AppError } from '../services/errors'
import { readBookContentFacts, readChapterSnapshot, readStoredChapters, type ChapterBookSnapshot } from './chapters-repository'
import { DatabaseConnection, StorageError } from './connection'
import type { SearchBookmark, SearchMark } from '../services/search/annotation-sources'
import { exportEntries, type BookExport } from '../services/export/book'
import { MAX_TXT_CHAPTERS } from '../services/chapters/outline'

type BookContentFacts = ReturnType<typeof readBookContentFacts>
type AnnotationKey = Pick<AnnotationRecord, 'createdAt' | 'id'>
type AnnotationRow = Record<string, SQLOutputValue>

const ANNOTATION_SELECT = `SELECT a.id, a.book_id, a.kind, a.chapter_id, a.chapter_title,
  a.locator_schema_version, a.locator_format,
  CASE WHEN length(CAST(a.start_locator_json AS BLOB)) <= ${128 + 18 * MAX_TEXT_SNIPPET_LENGTH}
    THEN a.start_locator_json END AS start_locator_json,
  CASE WHEN length(CAST(a.end_locator_json AS BLOB)) > ${128 + 18 * MAX_TEXT_SNIPPET_LENGTH}
    THEN 1 ELSE a.end_locator_json END AS end_locator_json,
  CASE WHEN length(CAST(a.note AS BLOB)) > ${3 * MAX_TEXT_SNIPPET_LENGTH} THEN 1 ELSE a.note END AS note,
  CASE WHEN length(CAST(a.quote AS BLOB)) > ${3 * MAX_TEXT_SNIPPET_LENGTH} THEN 1 ELSE a.quote END AS quote,
  a.orphaned, a.created_at, a.updated_at, c.id AS owned_chapter_id
  FROM annotations a LEFT JOIN chapters c ON c.id = a.chapter_id AND c.book_id = a.book_id
  WHERE a.book_id = ?`
const BOOKMARK_SELECT = ANNOTATION_SELECT + " AND a.kind = 'bookmark'"
const MARK_SELECT = ANNOTATION_SELECT + " AND a.kind != 'bookmark'"
const ANNOTATION_ORDER = 'ORDER BY a.created_at DESC, a.id ASC LIMIT ?'
const CURSOR = /^(bookmark|mark)\.v1\.([a-zA-Z0-9_-]{43})\.([^|]+)\|([\s\S]+)$/

function requireTxt(book: BookContentFacts): void {
  if (book.deletedAt !== null) throw new AppError('BOOK_NOT_FOUND', '这本书已不在书架中。')
  if (book.format !== 'txt') throw new AppError('UNSUPPORTED_FILE', '当前只支持 TXT 书签和批注。')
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

function validAnnotationId(id: unknown): id is string {
  return typeof id === 'string' && id.length <= 256 && id.trim() !== '' && !id.includes('\0') && [...id].length <= 128
}

function decodeAnnotationRow(row: AnnotationRow, book: BookContentFacts): AnnotationRecord {
  if (!validAnnotationId(row.id) || row.book_id !== book.bookId ||
    row.locator_schema_version !== LOCATOR_SCHEMA_VERSION || row.locator_format !== 'txt' ||
    typeof row.start_locator_json !== 'string' || (row.end_locator_json !== null && typeof row.end_locator_json !== 'string') ||
    (row.note !== null && typeof row.note !== 'string') ||
    (row.quote !== null && typeof row.quote !== 'string') || typeof row.created_at !== 'string' ||
    typeof row.updated_at !== 'string' || (row.orphaned !== 0 && row.orphaned !== 1) ||
    (row.chapter_title !== null && typeof row.chapter_title !== 'string') ||
    (row.chapter_id !== null && (typeof row.chapter_id !== 'string' || row.chapter_id !== row.owned_chapter_id))) {
    throw new StorageError('CORRUPT')
  }
  let storedStart: TxtLocator, end: TxtLocator | null
  try {
    storedStart = deserializeTxtLocator(row.start_locator_json)
    end = row.end_locator_json === null ? null : deserializeTxtLocator(row.end_locator_json)
  } catch { throw new StorageError('CORRUPT') }
  const record: AnnotationRecord = { id: row.id, kind: row.kind as AnnotationRecord['kind'], bookId: row.book_id, start: storedStart, end,
    chapterId: row.chapter_id, chapterTitle: row.chapter_title, quote: row.quote, note: row.note,
    createdAt: row.created_at, updatedAt: row.updated_at,
    ...(row.orphaned === 1 || (end ?? storedStart).offset > book.contentLength ? { orphaned: true } : {}) }
  if (!(row.kind === 'bookmark' ? isTxtBookmarkRecord(record) : isTxtMarkRecord(record))) throw new StorageError('CORRUPT')
  return record
}

function readConflictingBookmark(db: DatabaseSync, request: AnnotationCreateRequest, start: TxtLocator,
  book: BookContentFacts): AnnotationRecord {
  const row = db.prepare(`${BOOKMARK_SELECT}
    AND a.locator_schema_version = ? AND json_extract(a.start_locator_json, '$.offset') = ?
    AND a.locator_format = 'txt'`).get(request.bookId, start.schemaVersion, start.offset)
  if (!row) throw new StorageError('CORRUPT')
  const record = decodeAnnotationRow(row, book)
  if (record.orphaned) throw new BookmarkConflict()
  if (!validateV1IpcResponse(V1_IPC_CHANNELS.annotations.create, { ok: true, value: record }, request)) {
    throw new StorageError('CORRUPT')
  }
  return record
}

function readAnnotationRows(db: DatabaseSync, select: string, bookId: string, anchor: AnnotationKey | null, limit: number): AnnotationRow[] {
  if (!anchor) return db.prepare(`${select} ${ANNOTATION_ORDER}`).all(bookId, limit)

  // Each range can seek directly to its first key in the existing mixed-order index.
  const rows = db.prepare(`${select} AND a.created_at = ? AND a.id > ? ${ANNOTATION_ORDER}`)
    .all(bookId, anchor.createdAt, anchor.id, limit)
  if (rows.length < limit) {
    rows.push(...db.prepare(`${select} AND a.created_at < ? ${ANNOTATION_ORDER}`)
      .all(bookId, anchor.createdAt, limit - rows.length))
  }
  return rows
}

function invalidList(): never {
  throw new AppError('INVALID_REQUEST', '批注分页请求无效或游标已过期，请重新从首页加载。')
}

export function readSearchMarks(db: DatabaseSync, bookId: string): SearchMark[] {
  const book = readBookContentFacts(db, bookId)
  const marks: SearchMark[] = []
  for (const row of db.prepare(MARK_SELECT + ' ORDER BY a.id').iterate(bookId)) {
    const mark = decodeAnnotationRow(row, book)
    if (mark.start.format !== 'txt' || mark.quote === null) throw new StorageError('CORRUPT')
    marks.push({ id: mark.id, quote: mark.quote, note: mark.note, offset: mark.start.offset, orphaned: !!mark.orphaned })
  }
  return marks
}

export function readSearchBookmarks(db: DatabaseSync, bookId: string): SearchBookmark[] {
  const book = readBookContentFacts(db, bookId)
  const bookmarks: SearchBookmark[] = []
  for (const row of db.prepare(BOOKMARK_SELECT + ' ORDER BY a.id').iterate(bookId)) {
    const bookmark = decodeAnnotationRow(row, book)
    if (bookmark.start.format !== 'txt') throw new StorageError('CORRUPT')
    if (bookmark.quote === null || !bookmark.quote.trim()) continue
    bookmarks.push({ id: bookmark.id, quote: bookmark.quote, offset: bookmark.start.offset, orphaned: !!bookmark.orphaned })
  }
  return bookmarks
}

export class SqliteAnnotationsRepository {
  exportBook(bookId: string): BookExport {
    return this.connection.transaction(db => {
      const book = readChapterSnapshot(db, bookId)
      requireTxt(book)
      const metadata = db.prepare('SELECT title, author FROM books WHERE id = ?').get(bookId)
      if (typeof metadata?.title !== 'string' || !(metadata.author === null || typeof metadata.author === 'string')) {
        throw new StorageError('CORRUPT')
      }
      const chapters = book.state === 'ready' ? readStoredChapters(db, book, null, false, MAX_TXT_CHAPTERS) : []
      const records = []
      for (const row of db.prepare(ANNOTATION_SELECT).iterate(bookId)) {
        const record = decodeAnnotationRow(row, book)
        if (record.start.format !== 'txt') throw new StorageError('CORRUPT')
        records.push({ record, offset: record.start.offset })
      }
      return { title: metadata.title, author: metadata.author?.trim() ? metadata.author : null,
        entries: exportEntries(records, chapters, book.contentLength) }
    }, 'deferred')
  }

  searchMarks(bookId: string) {
    return this.connection.run(db => readSearchMarks(db, bookId))
  }

  searchBookmarks(bookId: string) {
    return this.connection.run(db => readSearchBookmarks(db, bookId))
  }

  private readonly cursorSecret = randomBytes(32)

  constructor(private readonly connection: DatabaseConnection, private readonly now: () => string = () => new Date().toISOString()) {}

  private signCursor(scope: string, book: BookContentFacts, { createdAt, id }: AnnotationKey): string {
    return createHmac('sha256', this.cursorSecret)
      .update(JSON.stringify([scope + '.v1', book.bookId, book.contentHash, book.contentLength, createdAt, id]))
      .digest('base64url')
  }

  private readCursor(scope: string, cursor: string | null, book: BookContentFacts): AnnotationKey | null {
    if (cursor === null) return null
    const match = CURSOR.exec(cursor)
    const [, type, signature, createdAt, id] = match ?? []
    if (scope !== type || signature === undefined || !isAnnotationTimestamp(createdAt) || !validAnnotationId(id)) return invalidList()
    const anchor = { createdAt, id }
    if (!timingSafeEqual(Buffer.from(signature), Buffer.from(this.signCursor(scope, book, anchor)))) return invalidList()
    return anchor
  }

  async list(request: AnnotationsListRequest): Promise<PageResponse<AnnotationRecord>> {
    return this.page(request, 'bookmark')
  }

  async listMarks(request: AnnotationsListRequest): Promise<PageResponse<AnnotationRecord>> {
    return this.page(request, 'mark')
  }

  private page(request: AnnotationsListRequest, scope: 'bookmark' | 'mark'): PageResponse<AnnotationRecord> {
    const { list, listMarks } = V1_IPC_CHANNELS.annotations
    if (!validateV1IpcRequest(scope === 'bookmark' ? list : listMarks, request)) return invalidList()
    const { bookId, cursor, pageSize } = request
    return this.connection.transaction((db) => {
      const book = readBookContentFacts(db, bookId)
      requireTxt(book)
      const anchor = this.readCursor(scope, cursor, book)
      const select = scope === 'bookmark' ? BOOKMARK_SELECT : MARK_SELECT
      const records = readAnnotationRows(db, select, bookId, anchor, pageSize + 1).map(row => decodeAnnotationRow(row, book))
      const items = records.slice(0, pageSize)
      const last = items.at(-1)
      const nextCursor = last && records.length > pageSize
        ? `${scope}.v1.${this.signCursor(scope, book, last)}.${last.createdAt}|${last.id}`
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

  update(request: AnnotationUpdateRequest): AnnotationRecord {
    const channel = V1_IPC_CHANNELS.annotations.update
    if (!validateV1IpcRequest(channel, request)) throw new AppError('INVALID_REQUEST', '批注编辑请求无效。')
    const { bookId, annotationId, kind, note, expectedUpdatedAt } = request
    return this.connection.transaction(db => {
      const book = readBookContentFacts(db, bookId)
      requireTxt(book)
      const row = db.prepare(`${MARK_SELECT} AND a.id = ?`).get(bookId, annotationId)
      if (!row) throw new AppError('BOOK_NOT_FOUND', '找不到这条批注。')
      const current = decodeAnnotationRow(row, book)
      if (current.updatedAt !== expectedUpdatedAt) throw new BookmarkConflict()
      const now = this.now()
      if (!isAnnotationTimestamp(now)) throw new StorageError('FAILED')
      const updatedAt = now > expectedUpdatedAt ? now : new Date(Date.parse(expectedUpdatedAt) + 1).toISOString()
      const value = { ...current, kind, note, updatedAt }
      if (!validateV1IpcResponse(channel, { ok: true, value }, request)) throw new StorageError('CORRUPT')
      db.prepare('UPDATE annotations SET kind = ?, note = ?, updated_at = ? WHERE book_id = ? AND id = ?')
        .run(kind, note, updatedAt, bookId, annotationId)
      return value
    })
  }

  deleteMark(request: AnnotationDeleteRequest): boolean {
    if (!validateV1IpcRequest(V1_IPC_CHANNELS.annotations.deleteMark, request)) {
      throw new AppError('INVALID_REQUEST', '批注删除请求无效。')
    }
    const { bookId, annotationId, expectedUpdatedAt } = request
    return this.connection.transaction(db => {
      requireTxt(readBookContentFacts(db, bookId))
      const row = db.prepare("SELECT updated_at FROM annotations WHERE book_id = ? AND id = ? AND kind != 'bookmark'")
        .get(bookId, annotationId)
      if (!row) return false
      if (row.updated_at !== expectedUpdatedAt) throw new BookmarkConflict()
      return db.prepare('DELETE FROM annotations WHERE book_id = ? AND id = ?').run(bookId, annotationId).changes === 1
    })
  }

  async create(userData: string, request: AnnotationCreateRequest, assertActive: () => void): Promise<AnnotationRecord> {
    if (!validateV1IpcRequest(V1_IPC_CHANNELS.annotations.create, request) ||
      (request.kind === 'bookmark' && (request.end !== null || request.note !== null))) {
      throw new AppError('INVALID_REQUEST', '批注请求无效。')
    }
    const { bookId, start, end, kind, note } = request
    if (start.format !== 'txt' || (end && end.format !== 'txt')) throw new AppError('UNSUPPORTED_FILE', '当前只支持 TXT 批注。')
    assertActive()
    const book = this.connection.run((db) => readChapterSnapshot(db, bookId))
    requireTxt(book)
    if (request.contentHash !== undefined && request.contentHash !== book.contentHash) throw new BookmarkConflict()
    if ((end ?? start).offset > book.contentLength) throw new AppError('INVALID_REQUEST', '批注超出正文范围。')
    let file: ReturnType<typeof openBookCanonical> | undefined
    try {
      const canonical = openBookCanonical(userData, bookId)
      file = canonical
      const quote = await readAnnotationExcerpt(canonical, book.contentHash, book.contentLength, start, assertActive, end)
      if (end && quote !== request.quote) throw new BookmarkConflict()
      return this.connection.transaction((db) => {
        const current = readChapterSnapshot(db, bookId)
        requireTxt(current)
        if (book.contentHash !== current.contentHash || book.contentLength !== current.contentLength) throw new BookmarkConflict()
        const chapter = currentChapter(db, current, start.offset)
        const timestamp = this.now()
        const record: AnnotationRecord = { id: randomUUID(), kind, bookId, start, end,
          chapterId: chapter?.id ?? null, chapterTitle: chapter?.title ?? null, quote, note,
          createdAt: timestamp, updatedAt: timestamp }
        if (!validateV1IpcResponse(V1_IPC_CHANNELS.annotations.create, { ok: true, value: record }, request)) {
          throw new StorageError('CORRUPT')
        }
        canonical.assertCurrent()
        assertActive()
        const { changes } = db.prepare(`INSERT INTO annotations
          (id, book_id, kind, chapter_id, chapter_title, locator_schema_version, locator_format, start_locator_json,
            end_locator_json, quote, note, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, 'txt', ?, ?, ?, ?, ?, ?)
          ON CONFLICT (book_id, locator_schema_version, json_extract(start_locator_json, '$.offset'))
            WHERE kind = 'bookmark' AND locator_format = 'txt' DO NOTHING`).run(record.id, bookId, kind,
          chapter?.id ?? null, chapter?.title ?? null, serializeTxtLocator(start), end && serializeTxtLocator(end),
          quote, note, record.createdAt, record.updatedAt)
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
