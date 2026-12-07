import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { V1_IPC_CHANNELS, type AnnotationCreateRequest, type AnnotationRecord } from '../../shared/ipc'
import { deserializeTxtLocatorWithinBounds, serializeTxtLocator, type TxtLocator } from '../../shared/locator'
import { validateV1IpcRequest, validateV1IpcResponse } from '../../shared/validation'
import { BookmarkConflict, readBookmarkExcerpt } from '../services/bookmark-excerpt'
import { openBookCanonical } from '../services/chapters/canonical-capability'
import { AppError } from '../services/errors'
import { readChapterSnapshot, readStoredChapters, type ChapterBookSnapshot } from './chapters-repository'
import { DatabaseConnection, StorageError } from './connection'

function requireTxt(book: ChapterBookSnapshot): void {
  if (book.deletedAt !== null) throw new AppError('BOOK_NOT_FOUND', '这本书已不在书架中。')
  if (book.format !== 'txt') throw new AppError('UNSUPPORTED_FILE', '当前只支持 TXT 书签。')
}

function currentChapter(db: DatabaseSync, book: ChapterBookSnapshot, anchor: number) {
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

function readConflictingBookmark(db: DatabaseSync, request: AnnotationCreateRequest, start: TxtLocator,
  contentLength: number): AnnotationRecord {
  const row = db.prepare(`SELECT a.id, a.book_id, a.kind, a.chapter_id, a.chapter_title, a.start_locator_json,
    a.end_locator_json, a.quote, a.note, a.orphaned, a.created_at, a.updated_at, c.id AS owned_chapter_id
    FROM annotations a LEFT JOIN chapters c ON c.id = a.chapter_id AND c.book_id = a.book_id
    WHERE a.book_id = ? AND a.locator_schema_version = ? AND json_extract(a.start_locator_json, '$.offset') = ?
      AND a.kind = 'bookmark' AND a.locator_format = 'txt'`).get(request.bookId, start.schemaVersion, start.offset)
  if (!row || typeof row.id !== 'string' || row.book_id !== request.bookId || row.kind !== 'bookmark' ||
    typeof row.start_locator_json !== 'string' || row.end_locator_json !== null || row.note !== null ||
    (row.quote !== null && typeof row.quote !== 'string') || typeof row.created_at !== 'string' ||
    typeof row.updated_at !== 'string' || (row.orphaned !== 0 && row.orphaned !== 1) ||
    (row.chapter_title !== null && typeof row.chapter_title !== 'string') ||
    (row.chapter_id !== null && (typeof row.chapter_id !== 'string' || row.chapter_id !== row.owned_chapter_id))) {
    throw new StorageError('CORRUPT')
  }
  if (row.orphaned === 1) throw new BookmarkConflict()

  let storedStart: TxtLocator
  try { storedStart = deserializeTxtLocatorWithinBounds(row.start_locator_json, contentLength) }
  catch { throw new StorageError('CORRUPT') }
  const record: AnnotationRecord = { id: row.id, kind: row.kind, bookId: row.book_id, start: storedStart, end: row.end_locator_json,
    chapterId: row.chapter_id, chapterTitle: row.chapter_title, quote: row.quote, note: row.note,
    createdAt: row.created_at, updatedAt: row.updated_at }
  if (!validateV1IpcResponse(V1_IPC_CHANNELS.annotations.create, { ok: true, value: record }, request)) {
    throw new StorageError('CORRUPT')
  }
  return record
}

export class SqliteAnnotationsRepository {
  constructor(private readonly connection: DatabaseConnection, private readonly now: () => string = () => new Date().toISOString()) {}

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
        return changes === 0 ? readConflictingBookmark(db, request, start, current.contentLength) : record
      })
    } catch (error) {
      if (error instanceof AppError) throw error
      throw new StorageError('FAILED')
    } finally {
      file?.close()
    }
  }
}
