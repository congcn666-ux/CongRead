import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { isBookFormat, isBookStatus, type BookFormat, type BookStatus } from '../../../shared/domain'
import { isSearchHash, isSearchIdentifier, isSearchPage, MAX_SEARCH_SNIPPET_LENGTH,
  type SearchHit, type SearchIndexStatus, type SearchPage, type SearchQuery } from '../../../shared/search'
import { StorageError } from '../../db/connection'
import { AppError } from '../errors'
import { isSearchDocument, type SearchDocument } from './contracts'
import { createLiteralMatcher } from './literal-matcher'

/** Main supplies current facts, never metadata inferred from a possibly stale cache. */
export interface SearchBookFacts {
  readonly id: string
  readonly contentHash: string
  readonly format: BookFormat
  readonly status: BookStatus
  readonly deletedAt: string | null
  readonly tagIds: readonly string[]
  readonly chapterRevision?: string
}
export interface SearchFactSnapshot {
  readonly book: SearchBookFacts
  readonly contentLength: number
}
export function invalidQuery(): never { throw new AppError('INVALID_REQUEST', '搜索请求无效或分页已过期，请重新搜索。') }
export function validateSearchBookFacts(book: SearchBookFacts): void {
  if (!book || !isSearchIdentifier(book.id) || !isSearchHash(book.contentHash) || !isBookFormat(book.format) ||
    (book.chapterRevision !== undefined && !isSearchHash(book.chapterRevision)) ||
    !isBookStatus(book.status) || !(book.deletedAt === null || (typeof book.deletedAt === 'string' &&
      Number.isFinite(Date.parse(book.deletedAt)))) || !Array.isArray(book.tagIds) || book.tagIds.length > 100 ||
    !book.tagIds.every(isSearchIdentifier) || new Set(book.tagIds).size !== book.tagIds.length) invalidQuery()
}
/** ASCII folding preserves UTF-16 offsets and does not change non-ASCII text. */
export function foldSearchEnglish(text: string): string { return text.replace(/[A-Z]/g, (character) => character.toLowerCase()) }
function hash(value: unknown): string { return createHash('sha256').update(JSON.stringify(value)).digest('hex') }
function fingerprint(book: SearchBookFacts, query: SearchQuery): string {
  const filters = query.filters
  return hash([query.schemaVersion, query.scope, foldSearchEnglish(query.keyword), query.pageSize, query.sort,
    [...filters.fields].sort(), [...filters.formats].sort(), [...filters.statuses].sort(), [...filters.tagIds].sort(),
    filters.includeDeleted, book.id, book.contentHash, book.format, book.status, book.deletedAt, [...book.tagIds].sort(),
    book.chapterRevision ?? null])
}
function decodeCursor(token: string | null, generation: string, queryHash: string): number {
  if (token === null) return 0
  try {
    const bytes = Buffer.from(token, 'base64url')
    if (bytes.toString('base64url') !== token) invalidQuery()
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    if (!value || typeof value !== 'object' || Array.isArray(value)) invalidQuery()
    const cursor = value as Record<string, unknown>
    if (Object.keys(cursor).sort().join(',') !== 'g,o,q,v' || cursor.v !== 1 || cursor.g !== generation || cursor.q !== queryHash ||
      typeof cursor.o !== 'number' || !Number.isSafeInteger(cursor.o) || cursor.o < 1) invalidQuery()
    return cursor.o
  } catch { return invalidQuery() }
}
function encodeCursor(generation: string, queryHash: string, offset: number): string {
  return Buffer.from(JSON.stringify({ v: 1, g: generation, q: queryHash, o: offset })).toString('base64url')
}
function safeBoundary(text: string, offset: number): number {
  const code = text.charCodeAt(offset)
  return code >= 0xdc00 && code <= 0xdfff ? offset - 1 : offset
}
function hit(document: SearchDocument, relative: number, length: number, keyword: string): SearchHit {
  const start = safeBoundary(document.text, Math.max(0, relative - 96))
  const end = safeBoundary(document.text, Math.min(document.text.length, start + MAX_SEARCH_SNIPPET_LENGTH))
  const matchOffset = document.sourceOffset + relative
  const locator = document.field === 'body' && document.locator.format === 'txt'
    ? { ...document.locator, offset: document.locator.offset + relative } : { ...document.locator }
  if (locator.quote) locator.quote = Object.freeze({ ...locator.quote })
  return Object.freeze({ id: hash([document.bookId, document.field, document.sourceId, matchOffset, keyword]),
    bookId: document.bookId, sourceId: document.sourceId, field: document.field,
    locator: Object.freeze(locator), matchOffset, matchLength: length,
    snippet: Object.freeze({ text: document.text.slice(start, end),
      highlight: Object.freeze({ start: relative - start, end: relative - start + length }) }) })
}
function checkedPage(page: SearchPage): SearchPage {
  if (!isSearchPage(page)) throw new StorageError('CORRUPT')
  return Object.freeze({ ...page, items: Object.freeze([...page.items]), coverage: Object.freeze({ ...page.coverage }) })
}

/** Synchronous, bounded SQLite engine; the production service runs this in a query worker. */
export function queryCachedBook(database: DatabaseSync, book: SearchBookFacts, query: SearchQuery,
  status: SearchIndexStatus, generation: string): SearchPage {
  if (query.scope.kind !== 'book' || query.scope.bookId !== book.id) invalidQuery()
  const queryHash = fingerprint(book, query), offset = decodeCursor(query.cursor, generation, queryHash)
  const included = query.filters.formats.includes(book.format) && query.filters.statuses.includes(book.status) &&
    (query.filters.includeDeleted || book.deletedAt === null) && query.filters.tagIds.every((id) => book.tagIds.includes(id))
  if (!included) {
    if (query.cursor !== null) invalidQuery()
    return checkedPage({ schemaVersion: 1, state: 'ready', items: [], total: 0, nextCursor: null, indexGeneration: generation,
      coverage: { indexedBooks: 0, pendingBooks: 0, failedBooks: 0, unsupportedBooks: 0 } })
  }
  if (status.state !== 'ready') {
    if (query.cursor !== null) invalidQuery()
    return checkedPage({ schemaVersion: 1, state: 'unavailable', items: [], total: null, nextCursor: null, indexGeneration: null,
      coverage: { indexedBooks: 0, pendingBooks: 1, failedBooks: 0, unsupportedBooks: 0 } })
  }
  const keyword = foldSearchEnglish(query.keyword), matches = createLiteralMatcher(keyword)
  // FTS5 cannot produce candidates for 1/2 code points. Scan bounded chunks in JS instead of LIKE,
  // which truncates at NUL and would lose valid hits. FTS is only a candidate accelerator, not truth.
  const useFts = [...keyword].length >= 3
  const fts = useFts ? ' AND id IN (SELECT rowid FROM search_fts WHERE search_fts MATCH ?)' : ''
  const statement = database.prepare(`SELECT chunk_key, source_id, field, format, locator_json, chunk_index,
    source_offset, owned_length, body FROM search_chunks WHERE book_id=?
    AND field IN (${query.filters.fields.map(() => '?').join(',')})${fts}
    ORDER BY field COLLATE BINARY, source_id COLLATE BINARY, source_offset`)
  const parameters = [book.id, ...query.filters.fields, ...(useFts ? [`"${keyword.replace(/"/g, '""')}"`] : [])]
  const items: SearchHit[] = []
  let total = 0, scanned = 0
  for (const row of statement.iterate(...parameters)) {
    if (++scanned > 65_536) throw new StorageError('CORRUPT')
    let locator: unknown
    try { locator = JSON.parse(typeof row.locator_json === 'string' ? row.locator_json : '') } catch { throw new StorageError('CORRUPT') }
    const document = { schemaVersion: 1, indexVersion: 1, id: row.chunk_key, bookId: book.id, contentHash: book.contentHash,
      sourceId: row.source_id, field: row.field, format: row.format, locator, chunkIndex: row.chunk_index,
      sourceOffset: row.source_offset, ownedLength: row.owned_length, text: row.body }
    if (!isSearchDocument(document) || document.format !== book.format) throw new StorageError('CORRUPT')
    for (const start of matches(document.text, document.ownedLength)) {
      total++
      if (total > offset && items.length < query.pageSize) items.push(hit(document, start, keyword.length, keyword))
    }
  }
  if (query.cursor !== null && offset >= total) invalidQuery()
  return checkedPage({ schemaVersion: 1, state: 'ready', items, total,
    nextCursor: offset + items.length < total ? encodeCursor(generation, queryHash, offset + items.length) : null,
    indexGeneration: generation, coverage: { indexedBooks: 1, pendingBooks: 0, failedBooks: 0, unsupportedBooks: 0 } })
}
