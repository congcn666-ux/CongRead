import { MAX_BOOK_TAGS, normalizeTagName } from '../../../shared/domain'
import { createHash } from 'node:crypto'
import type { DatabaseConnection } from '../../db/connection'
import { StorageError } from '../../db/connection'
import { MAX_CANONICAL_TEXT_BYTES, MAX_CANONICAL_TEXT_UNITS } from '../../../shared/models'
import { isSearchHash, isSearchIdentifier, isSearchText } from '../../../shared/search'
import { MAX_TEXT_SNIPPET_LENGTH } from '../../../shared/validation/ipc'
import { MAX_TXT_CHAPTERS } from '../chapters/outline'
import { isSearchDocument, SEARCH_CHUNK_LENGTH, SEARCH_CHUNK_OVERLAP, type SearchDocument } from './contracts'
import { MAX_SEARCH_CHUNKS_PER_BOOK, MAX_SEARCH_TEXT_UNITS_PER_BOOK, SearchRepository } from './repository'
import type { IndexExpectedFacts } from './worker-protocol'

function corrupt(): never { throw new StorageError('CORRUPT') }

/** Only for an owned writable copy. FTS integrity-check is an INSERT command; never run on a published file. */
export function assertSearchCacheIntegrity(connection: Pick<DatabaseConnection, 'run' | 'transaction'>,
  book: { readonly id: string; readonly contentHash: string } & Partial<IndexExpectedFacts>,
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
  const expectedTags = new Map<string, string>()
  if (book.tags !== undefined) {
    if (!book.chapterRevision || !Array.isArray(book.tags) || book.tags.length > MAX_BOOK_TAGS) corrupt()
    for (const tag of book.tags) {
      if (!tag || Object.keys(tag).length !== 2 || !isSearchIdentifier(tag.id) || expectedTags.has(tag.id) ||
        typeof tag.text !== 'string' || normalizeTagName(tag.text) !== tag.text) corrupt()
      expectedTags.set(tag.id, tag.text)
    }
  }
  if (book.author !== undefined && book.author !== null) {
    if (!book.chapterRevision || typeof book.author !== 'string' || !book.author.trim() ||
      book.author.length > 1000 || !isSearchText(book.author)) corrupt()
  }
  const expectedBookmarks = new Map<string, { readonly text: string; readonly offset: number }>()
  if (book.bookmarks !== undefined) {
    if (book.chapterRevision === undefined || !Array.isArray(book.bookmarks) ||
      book.bookmarks.length + expectedTags.size + expectedChapters.size > MAX_SEARCH_CHUNKS_PER_BOOK) corrupt()
    for (const bookmark of book.bookmarks) {
      if (!bookmark || Object.keys(bookmark).length !== 3 || !isSearchIdentifier(bookmark.id) || expectedBookmarks.has(bookmark.id) ||
        typeof bookmark.text !== 'string' || bookmark.text.length > MAX_TEXT_SNIPPET_LENGTH || !bookmark.text.trim() ||
        bookmark.text.includes('\0') || !isSearchText(bookmark.text) || !Number.isSafeInteger(bookmark.offset) ||
        bookmark.offset < 0 || bookmark.offset > book.contentLength!) corrupt()
      expectedBookmarks.set(bookmark.id, bookmark)
    }
  }
  const expectedMarks = new Map<string, { readonly text: string; readonly offset: number }>()
  if (book.marks !== undefined) {
    if (book.chapterRevision === undefined || !Array.isArray(book.marks) ||
      book.marks.length + expectedBookmarks.size + expectedTags.size + expectedChapters.size > MAX_SEARCH_CHUNKS_PER_BOOK) corrupt()
    for (const mark of book.marks) {
      if (!mark || Object.keys(mark).length !== 3 || !isSearchIdentifier(mark.id) || expectedMarks.has(mark.id) ||
        typeof mark.text !== 'string' || mark.text.length > MAX_TEXT_SNIPPET_LENGTH || !mark.text.trim() ||
        mark.text.includes('\0') || !isSearchText(mark.text) || !Number.isSafeInteger(mark.offset) ||
        mark.offset < 0 || mark.offset > book.contentLength!) corrupt()
      expectedMarks.set(mark.id, mark)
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
      let title: string | undefined, author: string | undefined, chapterCount = 0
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
        if (book.author !== undefined && chunk.field === 'author') {
          if (author !== undefined || book.author === null || chunk.chunkIndex !== 0 || chunk.text.length !== chunk.ownedLength ||
            chunk.locator.offset !== 0 || chunk.sourceId !== `${book.id}:author`) corrupt()
          author = chunk.text
        }
        if (book.chapterRevision !== undefined && chunk.field === 'chapter') {
          const expected = expectedChapters.get(chunk.sourceId)
          if (!expected || chunk.chunkIndex !== 0 || chunk.text.length !== chunk.ownedLength ||
            chunk.text !== expected.title || chunk.locator.offset !== expected.offset) corrupt()
          expectedChapters.delete(chunk.sourceId); chapterCount++
        }
        if (book.tags !== undefined && chunk.field === 'tag') {
          if (expectedTags.get(chunk.sourceId) !== chunk.text || chunk.chunkIndex !== 0 ||
            chunk.text.length !== chunk.ownedLength || chunk.locator.offset !== 0 ||
            chunk.id !== createHash('sha256').update(JSON.stringify([book.id, 'tag', chunk.sourceId, 0])).digest('hex')) corrupt()
          expectedTags.delete(chunk.sourceId)
        }
        if (book.bookmarks !== undefined && chunk.field === 'bookmark') {
          const expected = expectedBookmarks.get(chunk.sourceId)
          if (!expected || chunk.chunkIndex !== 0 || chunk.text.length !== chunk.ownedLength ||
            chunk.text !== expected.text || chunk.locator.offset !== expected.offset ||
            chunk.id !== createHash('sha256').update(JSON.stringify([book.id, 'bookmark', chunk.sourceId, 0])).digest('hex')) corrupt()
          expectedBookmarks.delete(chunk.sourceId)
        }
        if (book.marks !== undefined && chunk.field === 'note') {
          const expected = expectedMarks.get(chunk.sourceId)
          // Each excerpt and note owns one complete chunk with the stable key from chunkTxtDocument.
          if (!expected || chunk.chunkIndex !== 0 || chunk.text.length !== chunk.ownedLength ||
            chunk.text !== expected.text || chunk.locator.offset !== expected.offset ||
            chunk.id !== createHash('sha256').update(JSON.stringify([book.id, 'note', chunk.sourceId, 0])).digest('hex')) corrupt()
          expectedMarks.delete(chunk.sourceId)
        }
        previous = chunk
      }
      if ((previous && previous.text.length !== previous.ownedLength) || count !== books[0]!.chunk_count ||
        (book.chapterRevision !== undefined && (expectedChapters.size !== 0 || chapterCount !== book.chapters!.length)) ||
        expectedMarks.size !== 0 || expectedBookmarks.size !== 0 || expectedTags.size !== 0 || maximumLocator > bodyLength ||
        digest.digest('hex') !== book.contentHash ||
        (book.title !== undefined && title !== book.title) ||
        (book.author !== undefined && (author ?? null) !== book.author) ||
        (book.contentLength !== undefined && bodyLength !== book.contentLength)) corrupt()
      check(); progress(2)
      // rank=1 also compares external content, detecting silently missing or stale postings.
      database.exec("INSERT INTO search_fts(search_fts,rank) VALUES('integrity-check',1)")
      check(); progress(3)
    } finally { database.exec('ROLLBACK') }
  })
}
