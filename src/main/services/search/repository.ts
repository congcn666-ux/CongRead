import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { isBookFormat } from '../../../shared/domain'
import { MAX_BOOK_BYTES } from '../../../shared/models'
import { isSearchHash, isSearchIdentifier, isSearchIndexStatus, parseSearchQuery, SEARCH_INDEX_VERSION,
  type SearchIndexStatus, type SearchPage } from '../../../shared/search'
import { DatabaseConnection, StorageError } from '../../db/connection'
import { AppError } from '../errors'
import { isSearchDocument, parseSearchFieldUpdate, type SearchDocument, type SearchFieldUpdate } from './contracts'
import { invalidQuery, queryCachedBook, validateSearchBookFacts, type SearchBookFacts } from './query-book'

export const SEARCH_CACHE_APPLICATION_ID = 0x43475349 // CGSI, not the fact database.
export const MAX_SEARCH_CHUNKS_PER_BOOK = 65_536
export const MAX_SEARCH_TEXT_UNITS_PER_BOOK = 4 * MAX_BOOK_BYTES
const TABLES = ['search_meta', 'search_books', 'search_chunks', 'search_fts',
  'search_fts_data', 'search_fts_idx', 'search_fts_docsize', 'search_fts_config'].sort()
const SCHEMA = `
CREATE TABLE search_meta(id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL CHECK(version=1), generation TEXT NOT NULL) STRICT;
CREATE TABLE search_books(
  book_id TEXT PRIMARY KEY, content_hash TEXT NOT NULL, index_version INTEGER NOT NULL,
  updated_at TEXT NOT NULL, chunk_count INTEGER NOT NULL CHECK(chunk_count>=0),
  chapter_revision TEXT NOT NULL
) STRICT;
CREATE TABLE search_chunks(
  id INTEGER PRIMARY KEY, chunk_key TEXT NOT NULL UNIQUE, book_id TEXT NOT NULL REFERENCES search_books(book_id) ON DELETE CASCADE,
  source_id TEXT NOT NULL, field TEXT NOT NULL, format TEXT NOT NULL, locator_json TEXT NOT NULL,
  chunk_index INTEGER NOT NULL CHECK(chunk_index>=0), source_offset INTEGER NOT NULL CHECK(source_offset>=0),
  owned_length INTEGER NOT NULL CHECK(owned_length>0), body TEXT NOT NULL,
  UNIQUE(book_id, field, source_id, chunk_index)
) STRICT;
CREATE INDEX search_chunks_book ON search_chunks(book_id);
CREATE VIRTUAL TABLE search_fts USING fts5(body, content='search_chunks', content_rowid='id', tokenize='trigram');
`
interface IndexBook { readonly id: string; readonly contentHash: string }
export interface ChapterIndexBook extends IndexBook { readonly chapterRevision?: string }
const EMPTY_CHAPTER_REVISION = '0'.repeat(64)
interface ChunkTail {
  readonly chunkIndex: number
  readonly sourceOffset: number
  readonly ownedLength: number
  readonly text: string
  readonly txtOffset: number | null
}
function invalid(): never { throw new AppError('INVALID_REQUEST', '搜索索引输入无效。') }
function validateBook(book: ChapterIndexBook): void {
  if (!book || !isSearchIdentifier(book.id) || !isSearchHash(book.contentHash) ||
    (book.chapterRevision !== undefined && !isSearchHash(book.chapterRevision))) invalid()
}
function generation(database: DatabaseSync): string {
  const row = database.prepare('SELECT version, generation FROM search_meta WHERE id=1').get()
  if (row?.version !== 1 || !isSearchIdentifier(row.generation)) throw new StorageError('CORRUPT')
  return row.generation
}
function rotateGeneration(database: DatabaseSync): void {
  if (database.prepare('UPDATE search_meta SET generation=? WHERE id=1').run(randomUUID()).changes !== 1) throw new StorageError('CORRUPT')
}
function removeBook(database: DatabaseSync, bookId: string): boolean {
  // No virtual-table triggers: trusted_schema remains OFF. Delete postings before external content.
  database.prepare(`INSERT INTO search_fts(search_fts, rowid, body)
    SELECT 'delete', id, body FROM search_chunks WHERE book_id=?`).run(bookId)
  return database.prepare('DELETE FROM search_books WHERE book_id=?').run(bookId).changes > 0
}

function insertDocuments(database: DatabaseSync, target: IndexBook, documents: Iterable<SearchDocument>,
  initial: { count: number; textUnits: number; format?: SearchDocument['format'] } = { count: 0, textUnits: 0 },
  fields?: readonly SearchDocument['field'][]): number {
  const insert = database.prepare(`INSERT INTO search_chunks(chunk_key,book_id,source_id,field,format,locator_json,chunk_index,source_offset,owned_length,body)
    VALUES (?,?,?,?,?,?,?,?,?,?)`)
  const insertTerms = database.prepare('INSERT INTO search_fts(rowid,body) VALUES (?,?)')
  const sources = new Map<string, ChunkTail>()
  let { count, textUnits, format } = initial
  for (const document of documents) {
    if (!isSearchDocument(document) || document.bookId !== target.id || document.contentHash !== target.contentHash ||
      (format !== undefined && format !== document.format) || (fields && !fields.includes(document.field))) invalid()
    if (++count > MAX_SEARCH_CHUNKS_PER_BOOK || (textUnits += document.text.length) > MAX_SEARCH_TEXT_UNITS_PER_BOOK) {
      throw new AppError('FILE_TOO_LARGE', '搜索索引超过安全大小限制。')
    }
    format = document.format
    const sourceKey = `${document.field}:${document.sourceId}`
    const previous = sources.get(sourceKey)
    if (!previous) {
      if (document.chunkIndex !== 0 || document.sourceOffset !== 0) invalid()
    } else if (document.chunkIndex !== previous.chunkIndex + 1 ||
      document.sourceOffset !== previous.sourceOffset + previous.ownedLength ||
      (document.field === 'body' && document.locator.format === 'txt' && previous.txtOffset !== null &&
        document.locator.offset !== previous.txtOffset + previous.ownedLength) ||
      previous.text.length === previous.ownedLength || !document.text.startsWith(previous.text.slice(previous.ownedLength))) invalid()
    sources.set(sourceKey, { chunkIndex: document.chunkIndex, sourceOffset: document.sourceOffset,
      ownedLength: document.ownedLength, text: document.text,
      txtOffset: document.locator.format === 'txt' ? document.locator.offset : null })
    const result = insert.run(document.id, document.bookId, document.sourceId, document.field, document.format,
      JSON.stringify(document.locator), document.chunkIndex, document.sourceOffset, document.ownedLength, document.text)
    insertTerms.run(result.lastInsertRowid, document.text)
  }
  if ([...sources.values()].some((last) => last.text.length !== last.ownedLength)) invalid()
  return count
}

/** Stream retained chunks. SQL length(text) would undercount NUL and differs from UTF-16 for emoji. */
function retainedLimits(database: DatabaseSync, bookId: string): { count: number; textUnits: number; format?: SearchDocument['format'] } {
  let count = 0, textUnits = 0, format: SearchDocument['format'] | undefined
  for (const row of database.prepare('SELECT body,format FROM search_chunks WHERE book_id=?').iterate(bookId)) {
    if (typeof row.body !== 'string' || !isBookFormat(row.format) || (format !== undefined && format !== row.format)) throw new StorageError('CORRUPT')
    format = row.format
    if (++count > MAX_SEARCH_CHUNKS_PER_BOOK || (textUnits += row.body.length) > MAX_SEARCH_TEXT_UNITS_PER_BOOK) throw new StorageError('CORRUPT')
  }
  return { count, textUnits, format }
}

/** Dedicated rebuildable cache. The caller owns/validates its connection/path and closes it. */
export class SearchRepository {
  private readonly hasChapterRevision: boolean
  constructor(private readonly connection: Pick<DatabaseConnection, 'run' | 'transaction'>, options: { readonly readOnly?: boolean } = {}) {
    const inspect = (database: DatabaseSync) => {
      const applicationId = database.prepare('PRAGMA application_id').get()?.application_id
      const objects = database.prepare("SELECT name, type FROM sqlite_schema WHERE type IN ('table','view','trigger') AND name NOT LIKE 'sqlite_%' LIMIT 9").all()
      if (objects.length === 0 && applicationId === 0) {
        if (options.readOnly) throw new StorageError('CORRUPT')
        database.exec(SCHEMA)
        database.prepare('INSERT INTO search_meta(id,version,generation) VALUES (1,1,?)').run(randomUUID())
        database.exec(`PRAGMA application_id=${SEARCH_CACHE_APPLICATION_ID}`)
      } else if (applicationId !== SEARCH_CACHE_APPLICATION_ID || objects.some((row) => row.type !== 'table') ||
        JSON.stringify(objects.map((row) => row.name).sort()) !== JSON.stringify(TABLES)) {
        // Refuse unknown/nonempty databases, including CongRead's real fact schema. Never DROP to repair here.
        throw new StorageError('CORRUPT')
      }
      generation(database)
      const columns = database.prepare('PRAGMA table_info(search_books)').all().map((row) => row.name)
      const legacy = ['book_id', 'content_hash', 'index_version', 'updated_at', 'chunk_count']
      if (JSON.stringify(columns) === JSON.stringify(legacy)) return false
      if (JSON.stringify(columns) !== JSON.stringify([...legacy, 'chapter_revision'])) throw new StorageError('CORRUPT')
      return true
    }
    this.hasChapterRevision = options.readOnly ? connection.run(inspect) : connection.transaction(inspect)
  }

  getGeneration(): string { return this.connection.run(generation) }

  queryBook(book: SearchBookFacts, input: unknown): SearchPage {
    validateSearchBookFacts(book)
    let query
    try { query = parseSearchQuery(input) } catch { return invalidQuery() }
    return this.connection.run((database) => {
      // A read snapshot binds generation, counts and rows even if another connection replaces the cache.
      if (database.isTransaction) invalidQuery()
      database.exec('BEGIN')
      try {
        const result = queryCachedBook(database, book, query, this.getStatus(book), generation(database))
        database.exec('COMMIT')
        return result
      } catch (error) {
        try { database.exec('ROLLBACK') } catch { /* Keep the original safe error. */ }
        throw error
      }
    })
  }

  getStatus(book: ChapterIndexBook): SearchIndexStatus {
    validateBook(book)
    return this.connection.run((database) => {
      const row = database.prepare(`SELECT content_hash, index_version, updated_at,
        ${this.hasChapterRevision ? 'chapter_revision' : 'NULL AS chapter_revision'} FROM search_books WHERE book_id=?`).get(book.id)
      const reason = !row ? null : row.content_hash !== book.contentHash ? 'content-changed'
        : row.index_version !== SEARCH_INDEX_VERSION ? 'index-version'
          : book.chapterRevision !== undefined && row.chapter_revision !== book.chapterRevision ? 'facts-changed' : null
      const result = { schemaVersion: 1, bookId: book.id, contentHash: book.contentHash,
        state: row ? reason ? 'stale' : 'ready' : 'unindexed', staleReason: reason,
        indexedContentHash: row?.content_hash ?? null, indexVersion: row?.index_version ?? null,
        updatedAt: row?.updated_at ?? null, taskId: null, errorCode: null }
      if (!isSearchIndexStatus(result)) throw new StorageError('CORRUPT')
      return Object.freeze(result)
    })
  }

  /** Single atomic replacement; iterator/validation/SQLite failures restore the entire previous index. */
  replaceBook(book: ChapterIndexBook, documents: Iterable<SearchDocument>): SearchIndexStatus {
    validateBook(book)
    const target = Object.freeze({ id: book.id, contentHash: book.contentHash,
      chapterRevision: book.chapterRevision ?? EMPTY_CHAPTER_REVISION })
    if (!documents || typeof documents[Symbol.iterator] !== 'function') invalid()
    if (!this.hasChapterRevision) invalid()
    return this.connection.transaction((database) => {
      removeBook(database, target.id)
      database.prepare(`INSERT INTO search_books(book_id,content_hash,index_version,updated_at,chunk_count,chapter_revision)
        VALUES (?,?,?,?,0,?)`).run(target.id, target.contentHash, SEARCH_INDEX_VERSION, new Date().toISOString(), target.chapterRevision)
      const count = insertDocuments(database, target, documents)
      database.prepare('UPDATE search_books SET chunk_count=? WHERE book_id=?').run(count, target.id)
      rotateGeneration(database)
      return this.getStatus(target)
    })
  }

  /** Call only on an owned working copy; publication stays atomic at the service boundary. */
  updateFields(update: SearchFieldUpdate, documents: Iterable<SearchDocument>, chapterRevision?: string): SearchIndexStatus {
    const request = parseSearchFieldUpdate(update)
    if (!documents || typeof documents[Symbol.iterator] !== 'function') invalid()
    if (!this.hasChapterRevision || (chapterRevision !== undefined && !isSearchHash(chapterRevision))) invalid()
    const target = Object.freeze({ id: request.bookId, contentHash: request.contentHash })
    const expectedHash = request.expectedContentHash, expectedGeneration = request.expectedGeneration
    const fields = request.fields
    return this.connection.transaction((database) => {
      const row = database.prepare('SELECT content_hash,index_version FROM search_books WHERE book_id=?').get(target.id)
      if (!row || row.content_hash !== expectedHash || row.index_version !== SEARCH_INDEX_VERSION || generation(database) !== expectedGeneration) invalid()
      const placeholders = fields.map(() => '?').join(',')
      database.prepare(`INSERT INTO search_fts(search_fts,rowid,body)
        SELECT 'delete',id,body FROM search_chunks WHERE book_id=? AND field IN (${placeholders})`).run(target.id, ...fields)
      database.prepare(`DELETE FROM search_chunks WHERE book_id=? AND field IN (${placeholders})`).run(target.id, ...fields)
      const count = insertDocuments(database, target, documents, retainedLimits(database, target.id), fields)
      database.prepare(`UPDATE search_books SET content_hash=?,updated_at=?,chunk_count=?,chapter_revision=COALESCE(?,chapter_revision)
        WHERE book_id=?`).run(target.contentHash, new Date().toISOString(), count, chapterRevision ?? null, target.id)
      rotateGeneration(database)
      return this.getStatus(target)
    })
  }

  deleteBook(bookId: string): boolean {
    if (!isSearchIdentifier(bookId)) invalid()
    return this.connection.transaction((database) => {
      const removed = removeBook(database, bookId)
      if (removed) rotateGeneration(database)
      return removed
    })
  }
}
