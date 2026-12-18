import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { isBookFormat, isBookStatus, MAX_BOOK_TAGS, type BookFormat, type BookStatus } from '../../../shared/domain'
import { encodeSearchCursor, isSearchHash, isSearchIdentifier, isSearchPage, lastSearchPageStart, MAX_SEARCH_SNIPPET_LENGTH, searchNavigationMatches,
  type SearchFilters, type SearchHit, type SearchIndexStatus, type SearchPage, type SearchQuery } from '../../../shared/search'
import { StorageError } from '../../db/connection'
import { AppError } from '../errors'
import { isSearchDocument, type SearchDocument } from './contracts'
import { createLiteralMatcher } from '../../../shared/search/literal-matcher'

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
      Number.isFinite(Date.parse(book.deletedAt)))) || !Array.isArray(book.tagIds) || book.tagIds.length > MAX_BOOK_TAGS ||
    !book.tagIds.every(isSearchIdentifier) || new Set(book.tagIds).size !== book.tagIds.length) invalidQuery()
}
/** ASCII folding preserves UTF-16 offsets and does not change non-ASCII text. */
export function foldSearchEnglish(text: string): string { return text.replace(/[A-Z]/g, (character) => character.toLowerCase()) }
function hash(value: unknown): string { return createHash('sha256').update(JSON.stringify(value)).digest('hex') }
export function matchesBookFilters(book: SearchBookFacts, filters: SearchFilters): boolean {
  return filters.formats.includes(book.format) &&
    filters.statuses.includes(book.status) &&
    (filters.includeDeleted || book.deletedAt === null) &&
    filters.tagIds.every((id) => book.tagIds.includes(id)) &&
    (!filters.bookIds || filters.bookIds.length === 0 || filters.bookIds.includes(book.id))
}
function fingerprint(book: SearchBookFacts, query: SearchQuery): string {
  const filters = query.filters
  return hash([query.schemaVersion, query.scope, foldSearchEnglish(query.keyword), query.pageSize, query.sort,
    [...filters.fields].sort(), [...filters.formats].sort(), [...filters.statuses].sort(), [...filters.tagIds].sort(),
    filters.includeDeleted, book.id, book.contentHash, book.format, book.status, book.deletedAt, [...book.tagIds].sort(),
    book.chapterRevision ?? null, ...(filters.bookIds && filters.bookIds.length > 0 ? [[...filters.bookIds].sort()] : [])])
}
export function decodeSearchCursor(token: string | null, generation: string, queryHash: string): number {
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
function navigationFields(query: SearchQuery, generation: string, queryHash: string, contentHash: string, start: number, total: number) {
  if (!query.navigation) return {}
  const previous = Math.max(0, start - query.pageSize), last = lastSearchPageStart(total, query.pageSize)
  return { navigation: Object.freeze({ startIndex: start, contentHash, snapshotId: hash([generation, queryHash]),
    previousCursor: previous === 0 ? null : encodeSearchCursor(generation, queryHash, previous),
    lastCursor: last === 0 ? null : encodeSearchCursor(generation, queryHash, last) }) }
}
export function matchesBookNavigation(page: SearchPage, book: SearchBookFacts, query: SearchQuery): boolean {
  if (!query.navigation || page.state === 'unavailable') return page.navigation === undefined
  const queryHash = fingerprint(book, query)
  return page.navigation?.contentHash === book.contentHash && page.navigation.snapshotId === hash([page.indexGeneration, queryHash]) &&
    searchNavigationMatches(page, query, queryHash)
}
export function filteredSearchPage(book: SearchBookFacts, query: SearchQuery, generation: string): SearchPage {
  if (query.cursor !== null) invalidQuery()
  return checkedSearchPage({ schemaVersion: 1, state: 'ready', items: [], total: 0, nextCursor: null, indexGeneration: generation,
    ...(query.navigation ? navigationFields(query, generation, fingerprint(book, query), book.contentHash, 0, 0) : {}),
    coverage: { indexedBooks: 0, pendingBooks: 0, failedBooks: 0, unsupportedBooks: 0 } })
}
function safeBoundary(text: string, offset: number): number {
  const code = text.charCodeAt(offset)
  return code >= 0xdc00 && code <= 0xdfff ? offset - 1 : offset
}
export function createSearchHit(document: SearchDocument, relative: number, length: number, keyword: string): SearchHit {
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
export function checkedSearchPage(page: SearchPage): SearchPage {
  if (!isSearchPage(page)) throw new StorageError('CORRUPT')
  return Object.freeze({
    ...page,
    items: Object.freeze([...page.items]),
    coverage: Object.freeze({ ...page.coverage }),
    ...(page.groups
      ? {
          groups: Object.freeze({
            byBook: Object.freeze(page.groups.byBook.map(group => Object.freeze({ ...group }))),
            byField: Object.freeze(page.groups.byField.map(group => Object.freeze({ ...group }))),
            truncatedBooks: page.groups.truncatedBooks,
          }),
        }
      : {}),
  })
}

/** Synchronous, bounded SQLite engine; the production service runs this in a query worker. */
export function queryCachedBook(database: DatabaseSync, book: SearchBookFacts, query: SearchQuery,
  status: SearchIndexStatus, generation: string): SearchPage {
  if (query.scope.kind !== 'book' || query.scope.bookId !== book.id) invalidQuery()
  if (!matchesBookFilters(book, query.filters)) return filteredSearchPage(book, query, generation)
  const queryHash = fingerprint(book, query), offset = decodeSearchCursor(query.cursor, generation, queryHash)
  if (query.navigation && query.cursor !== null &&
    (offset % query.pageSize !== 0 || query.cursor !== encodeSearchCursor(generation, queryHash, offset))) invalidQuery()
  const bodyOnlyReady = status.state === 'stale' && status.staleReason === 'facts-changed' &&
    query.filters.fields.every((field) => field === 'body')
  if (status.state !== 'ready' && !bodyOnlyReady) {
    if (query.cursor !== null) invalidQuery()
    return checkedSearchPage({ schemaVersion: 1, state: 'unavailable', items: [], total: null, nextCursor: null, indexGeneration: null,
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
      if (total > offset && items.length < query.pageSize) items.push(createSearchHit(document, start, keyword.length, keyword))
    }
  }
  if (query.cursor !== null && offset >= total) invalidQuery()
  return checkedSearchPage({ schemaVersion: 1, state: 'ready', items, total,
    nextCursor: offset + items.length < total ? encodeSearchCursor(generation, queryHash, offset + items.length) : null,
    ...navigationFields(query, generation, queryHash, book.contentHash, offset, total),
    indexGeneration: generation, coverage: { indexedBooks: 1, pendingBooks: 0, failedBooks: 0, unsupportedBooks: 0 } })
}
