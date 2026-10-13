import { createHash } from 'node:crypto'
import type { DatabaseConnection } from '../../db/connection'
import { StorageError } from '../../db/connection'
import { MAX_CANONICAL_TEXT_BYTES, MAX_CANONICAL_TEXT_UNITS } from '../../../shared/models'
import { isSearchHash, isSearchIdentifier, isSearchText } from '../../../shared/search'
import { MAX_TXT_CHAPTERS } from '../chapters/outline'
import { isSearchDocument, SEARCH_CHUNK_LENGTH, SEARCH_CHUNK_OVERLAP, type SearchDocument } from './contracts'
import { MAX_SEARCH_CHUNKS_PER_BOOK, MAX_SEARCH_TEXT_UNITS_PER_BOOK, SearchRepository } from './repository'

function corrupt(): never { throw new StorageError('CORRUPT') }

/** Only for an owned writable copy. FTS integrity-check is an INSERT command; never run on a published file. */
export function assertSearchCacheIntegrity(connection: Pick<DatabaseConnection, 'run' | 'transaction'>,
  book: { readonly id: string; readonly contentHash: string; readonly title?: string; readonly contentLength?: number;
    readonly chapterRevision?: string; readonly chapters?: readonly { readonly id: string; readonly title: string; readonly offset: number }[] },
  check: () => void = () => undefined,
  progress: (phase: number) => void = () => undefined): void {
  const expectedChapters = new Map<string, { readonly title: string; readonly offset: number }>()
  if (book.chapterRevision !== undefined) {
    if (!isSearchHash(book.chapterRevision) || !Array.isArray(book.chapters) || book.chapters.length > MAX_TXT_CHAPTERS ||
      !Number.isSafeInteger(book.contentLength) || book.contentLength! < 0) corrupt()
    for (const chapter of book.chapters) {
      if (!chapter || !isSearchIdentifier(chapter.id) || typeof chapter.title !== 'string' || !chapter.title.trim() ||
        chapter.title.length > 64 || !isSearchText(chapter.title) || !Number.isSafeInteger(chapter.offset) ||
        chapter.offset < 0 || chapter.offset > book.contentLength! || expectedChapters.has(chapter.id)) corrupt()
      expectedChapters.set(chapter.id, { title: chapter.title, offset: chapter.offset })
    }
  }
  check(); progress(0)
  const repository = new SearchRepository(connection, { readOnly: true })
  connection.run((database) => {
    if (database.isTransaction) corrupt()
    // Always roll back: verification is never a cache mutation, even on the private copy.
    database.exec('BEGIN')
    try {
      const pages = database.prepare('PRAGMA integrity_check(1)').get()
      if (pages?.integrity_check !== 'ok' || database.prepare('PRAGMA foreign_key_check').get()) corrupt()
      const books = database.prepare('SELECT * FROM search_books LIMIT 2').all()
      if (books.length !== 1 || books[0]!.book_id !== book.id || books[0]!.content_hash !== book.contentHash ||
        books[0]!.index_version !== 1 || repository.getStatus(book).state !== 'ready' ||
        (book.chapterRevision !== undefined && books[0]!.chapter_revision !== book.chapterRevision) ||
        database.prepare('SELECT id FROM search_meta LIMIT 2').all().length !== 1) corrupt()
      const fts = database.prepare("SELECT sql FROM sqlite_schema WHERE name='search_fts'").get()?.sql
      if (typeof fts !== 'string' || fts.toLowerCase().replace(/\s/g, '') !==
        "createvirtualtablesearch_ftsusingfts5(body,content='search_chunks',content_rowid='id',tokenize='trigram')") corrupt()
      // Bound each allocation before selecting text/JSON; UTF-8 is at most 3 bytes per UTF-16 unit.
      if (database.prepare(`SELECT 1 FROM search_chunks WHERE length(CAST(body AS BLOB))>? OR
        length(CAST(locator_json AS BLOB))>16384 LIMIT 1`).get(3 * (SEARCH_CHUNK_LENGTH + SEARCH_CHUNK_OVERLAP))) corrupt()
      check(); progress(1)
      let count = 0, units = 0, key: string | undefined, previous: SearchDocument | undefined
      let bodySource: string | undefined, bodyLength = 0, bodyBytes = 0, maximumLocator = 0
      let title: string | undefined, chapterCount = 0
      const digest = createHash('sha256')
      for (const row of database.prepare('SELECT * FROM search_chunks ORDER BY field,source_id,chunk_index,id').iterate()) {
        check()
        let locator: unknown
        try { locator = JSON.parse(String(row.locator_json)) } catch { return corrupt() }
        const value = { schemaVersion: 1, indexVersion: 1, id: row.chunk_key, bookId: row.book_id, contentHash: book.contentHash,
          sourceId: row.source_id, field: row.field, format: row.format, locator, chunkIndex: row.chunk_index,
          sourceOffset: row.source_offset, ownedLength: row.owned_length, text: row.body }
        if (!isSearchDocument(value) || value.bookId !== book.id || value.format !== 'txt' ||
          ++count > MAX_SEARCH_CHUNKS_PER_BOOK || (units += value.text.length) > MAX_SEARCH_TEXT_UNITS_PER_BOOK) corrupt()
        const chunk = value as SearchDocument<'txt'>
        const nextKey = `${chunk.field}:${chunk.sourceId}`
        if (nextKey !== key) {
          if (previous && previous.text.length !== previous.ownedLength) corrupt()
          if (chunk.chunkIndex !== 0 || chunk.sourceOffset !== 0) corrupt()
          key = nextKey; previous = undefined
        }
        if (previous && (chunk.chunkIndex !== previous.chunkIndex + 1 ||
          chunk.sourceOffset !== previous.sourceOffset + previous.ownedLength || previous.text.length === previous.ownedLength ||
          !chunk.text.startsWith(previous.text.slice(previous.ownedLength)))) corrupt()
        maximumLocator = Math.max(maximumLocator, chunk.locator.offset)
        if (chunk.field === 'body') {
          if ((bodySource !== undefined && bodySource !== chunk.sourceId) || chunk.locator.offset !== chunk.sourceOffset) corrupt()
          bodySource = chunk.sourceId
          const text = chunk.text.slice(0, chunk.ownedLength)
          bodyLength += text.length; bodyBytes += Buffer.byteLength(text, 'utf8'); digest.update(text, 'utf8')
          if (bodyLength > MAX_CANONICAL_TEXT_UNITS || bodyBytes > MAX_CANONICAL_TEXT_BYTES) corrupt()
        }
        if (book.title !== undefined && chunk.field === 'title') {
          // Current titles are <=1000 units: exactly one complete logical document is expected.
          if (title !== undefined || chunk.chunkIndex !== 0 || chunk.text.length !== chunk.ownedLength || chunk.locator.offset !== 0) corrupt()
          title = chunk.text
        }
        if (book.chapterRevision !== undefined && chunk.field === 'chapter') {
          const expected = expectedChapters.get(chunk.sourceId)
          if (!expected || chunk.chunkIndex !== 0 || chunk.text.length !== chunk.ownedLength ||
            chunk.text !== expected.title || chunk.locator.offset !== expected.offset) corrupt()
          expectedChapters.delete(chunk.sourceId); chapterCount++
        }
        previous = chunk
      }
      if ((previous && previous.text.length !== previous.ownedLength) || count !== books[0]!.chunk_count ||
        (book.chapterRevision !== undefined && (expectedChapters.size !== 0 || chapterCount !== book.chapters!.length)) ||
        maximumLocator > bodyLength || digest.digest('hex') !== book.contentHash ||
        (book.title !== undefined && title !== book.title) || (book.contentLength !== undefined && bodyLength !== book.contentLength)) corrupt()
      check(); progress(2)
      // rank=1 also compares external content, detecting silently missing or stale postings.
      database.exec("INSERT INTO search_fts(search_fts,rank) VALUES('integrity-check',1)")
      check(); progress(3)
    } finally { database.exec('ROLLBACK') }
  })
}
