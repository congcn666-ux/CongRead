import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { encodeSearchCursor, MAX_SEARCH_BOOK_GROUPS, SEARCH_FIELDS,
  type SearchCoverage, type SearchField, type SearchGroups, type SearchHit, type SearchPage, type SearchQuery } from '../../../shared/search'
import { createLiteralMatcher } from '../../../shared/search/literal-matcher'
import { StorageError } from '../../db/connection'
import { isSearchDocument } from './contracts'
import { checkedSearchPage, createSearchHit, decodeSearchCursor, foldSearchEnglish, invalidQuery,
  matchesBookFilters, validateSearchBookFacts, type SearchBookFacts } from './query-book'
import { ReadOnlySearchConnection } from './read-only-connection'
import { SearchRepository } from './repository'

/** Bounded byte budget for serialized hits in a single library search page, leaving ample headroom under MAX_SEARCH_RESPONSE_BYTES. */
export const MAX_SEARCH_PAGE_BYTES = 1_500_000

export interface LibraryQueryEntry {
  readonly filename: string
  readonly dev: string
  readonly ino: string
  readonly book: SearchBookFacts
  readonly taskFailed?: boolean
}

export interface LibraryBaseCoverage {
  readonly pendingBooks: number
  readonly failedBooks: number
  readonly unsupportedBooks: number
}

function compareBinary(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export function libraryQueryFingerprint(query: SearchQuery): string {
  const { filters } = query
  return hash([
    query.schemaVersion, query.scope, foldSearchEnglish(query.keyword), query.pageSize, query.sort,
    [...filters.fields].sort(), [...filters.formats].sort(), [...filters.statuses].sort(),
    [...filters.tagIds].sort(), filters.bookIds && filters.bookIds.length > 0 ? [...filters.bookIds].sort() : [],
    filters.includeDeleted,
  ])
}

export function libraryGeneration(entries: readonly LibraryQueryEntry[], baseCoverage: LibraryBaseCoverage): string {
  const ordered = [...entries].sort((a, b) => compareBinary(a.book.id, b.book.id))
  return hash([
    ordered.map(entry => [entry.book.id, entry.dev, entry.ino, entry.book.contentHash, entry.book.chapterRevision ?? null, Boolean(entry.taskFailed)]),
    baseCoverage.pendingBooks, baseCoverage.failedBooks, baseCoverage.unsupportedBooks,
  ])
}

interface LibraryScanState {
  total: number
  items: SearchHit[]
  itemsBytes: number
  pageFull: boolean
  bookCount: number
  fieldCounts: Map<SearchField, number>
}

function hitByteLength(hit: SearchHit): number {
  return Buffer.byteLength(JSON.stringify(hit), 'utf8') + 1
}

function scanBookDatabase(
  database: DatabaseSync,
  book: SearchBookFacts,
  query: SearchQuery,
  keyword: string,
  matches: (text: string, ownedLength: number) => Iterable<number>,
  offset: number,
  maxPageBytes: number,
  state: LibraryScanState,
): void {
  const useFts = [...keyword].length >= 3
  const fts = useFts ? ' AND id IN (SELECT rowid FROM search_fts WHERE search_fts MATCH ?)' : ''
  const statement = database.prepare(`SELECT chunk_key, source_id, field, format, locator_json, chunk_index,
    source_offset, owned_length, body FROM search_chunks WHERE book_id=?
    AND field IN (${query.filters.fields.map(() => '?').join(',')})${fts}
    ORDER BY field COLLATE BINARY, source_id COLLATE BINARY, source_offset`)
  const parameters = [book.id, ...query.filters.fields, ...(useFts ? [`"${keyword.replace(/"/g, '""')}"`] : [])]
  let scanned = 0
  for (const row of statement.iterate(...parameters)) {
    if (++scanned > 65_536) throw new StorageError('CORRUPT')
    let locator: unknown
    try { locator = JSON.parse(typeof row.locator_json === 'string' ? row.locator_json : '') } catch { throw new StorageError('CORRUPT') }
    const document = {
      schemaVersion: 1, indexVersion: 1, id: row.chunk_key, bookId: book.id, contentHash: book.contentHash,
      sourceId: row.source_id, field: row.field, format: row.format, locator, chunkIndex: row.chunk_index,
      sourceOffset: row.source_offset, ownedLength: row.owned_length, text: row.body,
    }
    if (!isSearchDocument(document) || document.format !== book.format) throw new StorageError('CORRUPT')
    for (const start of matches(document.text, document.ownedLength)) {
      state.total += 1
      state.bookCount += 1
      state.fieldCounts.set(document.field, (state.fieldCounts.get(document.field) ?? 0) + 1)
      if (state.total > offset && !state.pageFull && state.items.length < query.pageSize) {
        const hit = createSearchHit(document, start, keyword.length, keyword)
        const bytes = hitByteLength(hit)
        if (state.items.length > 0 && state.itemsBytes + bytes > maxPageBytes) {
          state.pageFull = true
        } else {
          state.items.push(hit)
          state.itemsBytes += bytes
          if (state.items.length >= query.pageSize) state.pageFull = true
        }
      }
    }
  }
}

function buildGroups(
  bookCounts: ReadonlyMap<string, number>,
  fieldCounts: ReadonlyMap<SearchField, number>,
): SearchGroups {
  const sortedBooks = [...bookCounts.entries()]
    .sort((a, b) => (b[1] - a[1]) || compareBinary(a[0], b[0]))
  const truncatedBooks = sortedBooks.length > MAX_SEARCH_BOOK_GROUPS
  const byBook = (truncatedBooks ? sortedBooks.slice(0, MAX_SEARCH_BOOK_GROUPS) : sortedBooks)
    .map(([bookId, count]) => ({ bookId, count }))
  const byField = SEARCH_FIELDS
    .map(field => ({ field, count: fieldCounts.get(field) ?? 0 }))
    .filter(entry => entry.count > 0)
  return { byBook, byField, truncatedBooks }
}

/** Runs inside a read-only query worker across all candidate cached books in deterministic bookId order. */
export function queryCachedLibrary(
  entries: readonly LibraryQueryEntry[],
  query: SearchQuery,
  baseCoverage: LibraryBaseCoverage,
  generation: string,
  inspectEntry: (entry: LibraryQueryEntry) => void,
  options: { readonly maxPageBytes?: number } = {},
): SearchPage {
  if (query.scope.kind !== 'library') invalidQuery()
  const queryHash = libraryQueryFingerprint(query)
  const offset = decodeSearchCursor(query.cursor, generation, queryHash)
  const keyword = foldSearchEnglish(query.keyword)
  const matches = createLiteralMatcher(keyword)
  const maxPageBytes = options.maxPageBytes ?? MAX_SEARCH_PAGE_BYTES
  const orderedEntries = [...entries].sort((a, b) => compareBinary(a.book.id, b.book.id))

  let indexedBooks = 0
  let pendingBooks = baseCoverage.pendingBooks
  let failedBooks = baseCoverage.failedBooks
  const unsupportedBooks = baseCoverage.unsupportedBooks
  let total = 0
  let items: SearchHit[] = []
  let itemsBytes = 0
  let pageFull = false
  const bookCounts = new Map<string, number>()
  const fieldCounts = new Map<SearchField, number>()

  for (const entry of orderedEntries) {
    validateSearchBookFacts(entry.book)
    if (!matchesBookFilters(entry.book, query.filters)) continue
    let connection: ReadOnlySearchConnection | undefined
    try {
      inspectEntry(entry)
      connection = new ReadOnlySearchConnection(entry.filename)
      const repository = new SearchRepository(connection, { readOnly: true })
      const status = repository.getStatus(entry.book)
      const bodyOnlyReady = status.state === 'stale' && status.staleReason === 'facts-changed' &&
        query.filters.fields.every((field) => field === 'body')
      if (status.state !== 'ready' && !bodyOnlyReady) {
        if (entry.taskFailed) failedBooks += 1
        else pendingBooks += 1
        continue
      }
      const prevItemsLength = items.length
      const bookFieldCounts = new Map<SearchField, number>()
      const bookState: LibraryScanState = {
        total,
        items,
        itemsBytes,
        pageFull,
        bookCount: 0,
        fieldCounts: bookFieldCounts,
      }
      try {
        connection.run(database => scanBookDatabase(database, entry.book, query, keyword, matches, offset, maxPageBytes, bookState))
        inspectEntry(entry)
      } catch (error) {
        items.length = prevItemsLength
        throw error
      }
      total = bookState.total
      itemsBytes = bookState.itemsBytes
      pageFull = bookState.pageFull
      if (bookState.bookCount > 0) {
        bookCounts.set(entry.book.id, bookState.bookCount)
        for (const [field, count] of bookFieldCounts) {
          fieldCounts.set(field, (fieldCounts.get(field) ?? 0) + count)
        }
      }
      indexedBooks += 1
    } catch {
      failedBooks += 1
    } finally {
      connection?.close()
    }
  }

  const coverage: SearchCoverage = { indexedBooks, pendingBooks, failedBooks, unsupportedBooks }
  const unavailable = pendingBooks + failedBooks + unsupportedBooks
  if (indexedBooks === 0 && unavailable > 0) {
    if (query.cursor !== null) invalidQuery()
    return checkedSearchPage({
      schemaVersion: 1, state: 'unavailable', items: [], total: null, nextCursor: null, indexGeneration: null, coverage,
    })
  }
  if (query.cursor !== null && offset >= total) invalidQuery()
  const pageState: SearchPage['state'] = unavailable > 0 ? 'partial' : 'ready'
  const nextCursor = offset + items.length < total
    ? encodeSearchCursor(generation, queryHash, offset + items.length)
    : null
  const groups = buildGroups(bookCounts, fieldCounts)
  return checkedSearchPage({
    schemaVersion: 1, state: pageState, items, total, nextCursor, indexGeneration: generation, coverage, groups,
  })
}
