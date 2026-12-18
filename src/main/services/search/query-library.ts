import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { encodeSearchCursor, type SearchCoverage, type SearchHit, type SearchPage, type SearchQuery } from '../../../shared/search'
import { createLiteralMatcher } from '../../../shared/search/literal-matcher'
import { StorageError } from '../../db/connection'
import { isSearchDocument } from './contracts'
import { checkedSearchPage, createSearchHit, decodeSearchCursor, foldSearchEnglish, invalidQuery,
  matchesBookFilters, validateSearchBookFacts, type SearchBookFacts } from './query-book'
import { ReadOnlySearchConnection } from './read-only-connection'
import { SearchRepository } from './repository'

export interface LibraryQueryEntry {
  readonly filename: string
  readonly dev: string
  readonly ino: string
  readonly book: SearchBookFacts
}

export interface LibraryBaseCoverage {
  readonly pendingBooks: number
  readonly failedBooks: number
  readonly unsupportedBooks: number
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
  return hash([
    entries.map(entry => [entry.book.id, entry.dev, entry.ino, entry.book.contentHash, entry.book.chapterRevision ?? null]),
    baseCoverage.pendingBooks, baseCoverage.failedBooks, baseCoverage.unsupportedBooks,
  ])
}

function scanBookDatabase(
  database: DatabaseSync,
  book: SearchBookFacts,
  query: SearchQuery,
  keyword: string,
  matches: (text: string, ownedLength: number) => Iterable<number>,
  offset: number,
  state: { total: number; items: SearchHit[] },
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
      if (state.total > offset && state.items.length < query.pageSize) {
        state.items.push(createSearchHit(document, start, keyword.length, keyword))
      }
    }
  }
}

/** Runs inside a read-only query worker across all candidate cached books in deterministic bookId order. */
export function queryCachedLibrary(
  entries: readonly LibraryQueryEntry[],
  query: SearchQuery,
  baseCoverage: LibraryBaseCoverage,
  generation: string,
  inspectEntry: (entry: LibraryQueryEntry) => void,
): SearchPage {
  if (query.scope.kind !== 'library') invalidQuery()
  const queryHash = libraryQueryFingerprint(query)
  const offset = decodeSearchCursor(query.cursor, generation, queryHash)
  const keyword = foldSearchEnglish(query.keyword)
  const matches = createLiteralMatcher(keyword)

  let indexedBooks = 0
  let pendingBooks = baseCoverage.pendingBooks
  let failedBooks = baseCoverage.failedBooks
  const unsupportedBooks = baseCoverage.unsupportedBooks
  const state: { total: number; items: SearchHit[] } = { total: 0, items: [] }

  for (const entry of entries) {
    validateSearchBookFacts(entry.book)
    if (!matchesBookFilters(entry.book, query.filters)) continue
    let connection: ReadOnlySearchConnection | undefined
    try {
      inspectEntry(entry)
      connection = new ReadOnlySearchConnection(entry.filename)
      const repository = new SearchRepository(connection, { readOnly: true })
      const status = repository.getStatus(entry.book)
      if (status.state !== 'ready') {
        pendingBooks += 1
        continue
      }
      const bookState: { total: number; items: SearchHit[] } = { total: state.total, items: [...state.items] }
      connection.run(database => scanBookDatabase(database, entry.book, query, keyword, matches, offset, bookState))
      inspectEntry(entry)
      state.total = bookState.total
      state.items = bookState.items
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
  if (query.cursor !== null && offset >= state.total) invalidQuery()
  const pageState: SearchPage['state'] = unavailable > 0 ? 'partial' : 'ready'
  const nextCursor = offset + state.items.length < state.total
    ? encodeSearchCursor(generation, queryHash, offset + state.items.length)
    : null
  return checkedSearchPage({
    schemaVersion: 1, state: pageState, items: state.items, total: state.total, nextCursor, indexGeneration: generation, coverage,
  })
}
