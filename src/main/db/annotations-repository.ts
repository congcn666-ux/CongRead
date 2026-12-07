import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { V1_IPC_CHANNELS, type AnnotationCreateRequest, type AnnotationRecord } from '../../shared/ipc'
import { serializeTxtLocator } from '../../shared/locator'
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
        if (changes === 0) throw new BookmarkConflict()
        return record
      })
    } catch (error) {
      if (error instanceof AppError) throw error
      throw new StorageError('FAILED')
    } finally {
      file?.close()
    }
  }
}
