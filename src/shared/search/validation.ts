/// <reference lib="es2024.string" />

import { isBookFormat, isBookStatus, isTaskErrorCode, isTaskId } from '../domain'
import { isEpubLocator, isPdfLocator, isTxtLocator, type Locator } from '../locator'
import { MAX_SEARCH_BOOK_GROUPS, MAX_SEARCH_CURSOR_LENGTH, MAX_SEARCH_FILTER_VALUES, MAX_SEARCH_PAGE_SIZE, MAX_SEARCH_QUERY_LENGTH,
  MAX_SEARCH_SNIPPET_LENGTH, SEARCH_FIELDS, SEARCH_INDEX_VERSION, type SearchFilters, type SearchGroups, type SearchHit,
  type SearchIndexStatus, type SearchPage, type SearchQuery } from './contracts'

type RecordValue = Record<string, unknown>
function record(value: unknown): value is RecordValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}
function keys(value: RecordValue, required: readonly string[], optional: readonly string[] = []): boolean {
  return required.every((key) => Object.hasOwn(value, key)) &&
    Object.keys(value).every((key) => required.includes(key) || optional.includes(key))
}
export function isSearchIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 256 && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value)
}
function units(value: unknown): value is number { return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 }
export function isSearchHash(value: unknown): value is string { return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value) }
function cursor(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && value.length <= MAX_SEARCH_CURSOR_LENGTH && /^[A-Za-z0-9_-]+$/.test(value))
}
function list<T>(value: unknown, predicate: (item: unknown) => item is T, allowEmpty = false): value is T[] {
  return Array.isArray(value) && (allowEmpty || value.length > 0) && value.length <= MAX_SEARCH_FILTER_VALUES &&
    value.every(predicate) && new Set(value).size === value.length
}
export function isSearchField(value: unknown): value is SearchHit['field'] {
  return typeof value === 'string' && SEARCH_FIELDS.some((field) => field === value)
}
/** Reject unpaired surrogates before SQLite's UTF-8 conversion can change offsets or query semantics. */
export function isSearchText(value: unknown): value is string {
  return typeof value === 'string' && value.isWellFormed()
}
export function isSearchLocator(value: unknown): value is Locator {
  if (!record(value)) return false
  const required = value.format === 'txt' ? ['schemaVersion', 'format', 'offset']
    : value.format === 'epub' ? ['schemaVersion', 'format', 'cfi', 'spineIndex'] : ['schemaVersion', 'format', 'pageIndex']
  const optional = value.format === 'pdf' ? ['x', 'y', 'quote'] : ['quote']
  if (!keys(value, required, optional) || (value.format === 'epub' && (typeof value.cfi !== 'string' || value.cfi.length > 4096))) return false
  if (!isTxtLocator(value) && !isEpubLocator(value) && !isPdfLocator(value)) return false
  return value.quote === undefined || [value.quote.exact, value.quote.prefix, value.quote.suffix]
    .every((part) => part === undefined || (part.length <= 1000 && isSearchText(part)))
}
function filters(value: unknown): value is SearchFilters {
  return record(value) && keys(value, ['fields', 'formats', 'statuses', 'tagIds', 'includeDeleted'], ['bookIds']) &&
    list(value.fields, isSearchField) && list(value.formats, isBookFormat) && list(value.statuses, isBookStatus) &&
    list(value.tagIds, isSearchIdentifier, true) &&
    (!Object.hasOwn(value, 'bookIds') || list(value.bookIds, isSearchIdentifier, true)) &&
    typeof value.includeDeleted === 'boolean'
}

export class SearchContractError extends Error {
  constructor() { super('Invalid search contract'); this.name = 'SearchContractError' }
}
/** Normalize an untrusted request into a detached, deeply frozen contract. No implicit coercion. */
export function parseSearchQuery(value: unknown): SearchQuery {
  if (!record(value) || !keys(value, ['schemaVersion', 'scope', 'keyword'], ['cursor', 'pageSize', 'filters', 'navigation']) ||
    (Object.hasOwn(value, 'navigation') && (value.navigation !== true || !record(value.scope) || value.scope.kind !== 'book')) ||
    value.schemaVersion !== 1 || !record(value.scope) ||
    !((value.scope.kind === 'library' && keys(value.scope, ['kind'])) ||
      (value.scope.kind === 'book' && keys(value.scope, ['kind', 'bookId']) && isSearchIdentifier(value.scope.bookId))) ||
    typeof value.keyword !== 'string' || value.keyword.length > MAX_SEARCH_QUERY_LENGTH ||
    !isSearchText(value.keyword) || value.keyword.trim().length === 0 ||
    value.keyword.includes('\0')) throw new SearchContractError()
  if (Object.hasOwn(value, 'filters') && (!record(value.filters) ||
    !keys(value.filters, [], ['fields', 'formats', 'statuses', 'tagIds', 'bookIds', 'includeDeleted']))) throw new SearchContractError()
  const inputFilters = (value.filters ?? {}) as RecordValue
  const normalizedFilters = {
    fields: Object.hasOwn(inputFilters, 'fields') ? inputFilters.fields : [...SEARCH_FIELDS],
    formats: Object.hasOwn(inputFilters, 'formats') ? inputFilters.formats : ['txt', 'epub', 'pdf'],
    statuses: Object.hasOwn(inputFilters, 'statuses') ? inputFilters.statuses : ['unread', 'reading', 'finished'],
    tagIds: Object.hasOwn(inputFilters, 'tagIds') ? inputFilters.tagIds : [],
    ...(Object.hasOwn(inputFilters, 'bookIds') ? { bookIds: inputFilters.bookIds } : {}),
    includeDeleted: Object.hasOwn(inputFilters, 'includeDeleted') ? inputFilters.includeDeleted : false,
  }
  const pageSize = Object.hasOwn(value, 'pageSize') ? value.pageSize : 20
  const next = Object.hasOwn(value, 'cursor') ? value.cursor : null
  if (!filters(normalizedFilters) || !units(pageSize) || pageSize < 1 || pageSize > MAX_SEARCH_PAGE_SIZE || !cursor(next)) throw new SearchContractError()
  const scope = value.scope.kind === 'book'
    ? { kind: 'book' as const, bookId: value.scope.bookId as string }
    : { kind: 'library' as const }
  return Object.freeze({ schemaVersion: 1, scope: Object.freeze(scope), keyword: value.keyword, pageSize, cursor: next,
    ...(value.navigation === true ? { navigation: true as const } : {}),
    sort: 'document-order', filters: Object.freeze({ fields: Object.freeze([...normalizedFilters.fields]),
      formats: Object.freeze([...normalizedFilters.formats]), statuses: Object.freeze([...normalizedFilters.statuses]),
      tagIds: Object.freeze([...normalizedFilters.tagIds]),
      ...(normalizedFilters.bookIds !== undefined ? { bookIds: Object.freeze([...normalizedFilters.bookIds]) } : {}),
      includeDeleted: normalizedFilters.includeDeleted }) })
}

export function isSearchIndexStatus(value: unknown): value is SearchIndexStatus {
  if (!record(value) || !keys(value, ['schemaVersion', 'bookId', 'state', 'staleReason', 'contentHash', 'indexedContentHash', 'indexVersion', 'updatedAt', 'taskId', 'errorCode']) ||
    value.schemaVersion !== 1 || !isSearchIdentifier(value.bookId) || !isSearchHash(value.contentHash) ||
    !(value.indexedContentHash === null || isSearchHash(value.indexedContentHash)) ||
    !(value.indexVersion === null || (units(value.indexVersion) && value.indexVersion > 0)) ||
    !(value.updatedAt === null || (typeof value.updatedAt === 'string' && value.updatedAt.length <= 32 &&
      Number.isFinite(Date.parse(value.updatedAt)) && new Date(value.updatedAt).toISOString() === value.updatedAt)) ||
    !(value.taskId === null || isTaskId(value.taskId)) || !(value.errorCode === null || isTaskErrorCode(value.errorCode))) return false
  const indexed = value.indexedContentHash !== null && value.indexVersion !== null && value.updatedAt !== null
  if ((value.indexedContentHash === null) !== (value.indexVersion === null)) return false
  if (value.state !== 'stale' && value.staleReason !== null) return false
  switch (value.state) {
    case 'ready': return indexed && value.indexedContentHash === value.contentHash && value.indexVersion === SEARCH_INDEX_VERSION && value.taskId === null && value.errorCode === null
    case 'stale': return indexed && value.taskId === null && value.errorCode === null &&
      ((value.staleReason === 'content-changed' && value.indexedContentHash !== value.contentHash) ||
        (value.staleReason === 'index-version' && value.indexVersion !== SEARCH_INDEX_VERSION) || value.staleReason === 'facts-changed')
    case 'unindexed': case 'unsupported': return !indexed && value.indexedContentHash === null && value.updatedAt === null && value.taskId === null && value.errorCode === null
    case 'queued': case 'indexing': return value.taskId !== null && value.errorCode === null && (value.indexedContentHash === null || indexed)
    case 'failed': return value.taskId === null && value.errorCode !== null && (value.indexedContentHash === null || indexed)
    default: return false
  }
}

export function isSearchHit(value: unknown): value is SearchHit {
  if (!record(value) || !keys(value, ['id', 'bookId', 'sourceId', 'field', 'locator', 'matchOffset', 'matchLength', 'snippet']) ||
    !isSearchIdentifier(value.id) || !isSearchIdentifier(value.bookId) || !isSearchIdentifier(value.sourceId) ||
    !isSearchField(value.field) || !isSearchLocator(value.locator) || !units(value.matchOffset) ||
    !units(value.matchLength) || value.matchLength < 1 || value.matchLength > MAX_SEARCH_QUERY_LENGTH ||
    !Number.isSafeInteger(value.matchOffset + value.matchLength) || !record(value.snippet) ||
    !keys(value.snippet, ['text', 'highlight']) || typeof value.snippet.text !== 'string' ||
    value.snippet.text.length > MAX_SEARCH_SNIPPET_LENGTH || !isSearchText(value.snippet.text) || !record(value.snippet.highlight) ||
    !keys(value.snippet.highlight, ['start', 'end'])) return false
  const { start, end } = value.snippet.highlight
  return units(start) && units(end) && end > start && end <= value.snippet.text.length && end - start === value.matchLength &&
    isSearchText(value.snippet.text.slice(0, start)) && isSearchText(value.snippet.text.slice(start, end))
}

function isSearchGroups(value: unknown, total: number): value is SearchGroups {
  if (!record(value) || !keys(value, ['byBook', 'byField', 'truncatedBooks']) ||
    !Array.isArray(value.byBook) || value.byBook.length > MAX_SEARCH_BOOK_GROUPS ||
    !Array.isArray(value.byField) || value.byField.length > SEARCH_FIELDS.length ||
    typeof value.truncatedBooks !== 'boolean') return false
  const seenBooks = new Set<string>()
  let bookSum = 0
  for (const group of value.byBook) {
    if (!record(group) || !keys(group, ['bookId', 'count']) || !isSearchIdentifier(group.bookId) ||
      seenBooks.has(group.bookId) || !units(group.count) || group.count < 1) return false
    seenBooks.add(group.bookId)
    bookSum += group.count
    if (!Number.isSafeInteger(bookSum)) return false
  }
  if (value.truncatedBooks ? (value.byBook.length !== MAX_SEARCH_BOOK_GROUPS || bookSum > total) : bookSum !== total) return false
  const seenFields = new Set<string>()
  let fieldSum = 0
  for (const group of value.byField) {
    if (!record(group) || !keys(group, ['field', 'count']) || !isSearchField(group.field) ||
      seenFields.has(group.field) || !units(group.count) || group.count < 1) return false
    seenFields.add(group.field)
    fieldSum += group.count
    if (!Number.isSafeInteger(fieldSum)) return false
  }
  return fieldSum === total
}

export function isSearchPage(value: unknown): value is SearchPage {
  if (!record(value) || !keys(value, ['schemaVersion', 'state', 'items', 'total', 'nextCursor', 'indexGeneration', 'coverage'], ['navigation', 'groups']) ||
    value.schemaVersion !== 1 || !Array.isArray(value.items) || value.items.length > MAX_SEARCH_PAGE_SIZE || !value.items.every(isSearchHit) ||
    new Set(value.items.map((item) => item.id)).size !== value.items.length ||
    !(value.total === null || (units(value.total) && value.total >= value.items.length)) || !cursor(value.nextCursor) ||
    !(value.indexGeneration === null || isSearchIdentifier(value.indexGeneration)) || !record(value.coverage) ||
    !keys(value.coverage, ['indexedBooks', 'pendingBooks', 'failedBooks', 'unsupportedBooks']) || !Object.values(value.coverage).every(units)) return false
  const coverage = value.coverage as unknown as SearchPage['coverage']
  const unavailable = coverage.pendingBooks + coverage.failedBooks + coverage.unsupportedBooks
  if (!Number.isSafeInteger(coverage.indexedBooks + unavailable)) return false
  if (Object.hasOwn(value, 'navigation')) {
    const nav = value.navigation
    if (value.state === 'unavailable' || !record(nav) ||
      !keys(nav, ['startIndex', 'previousCursor', 'lastCursor', 'snapshotId', 'contentHash']) ||
      !units(nav.startIndex) || !cursor(nav.previousCursor) || !cursor(nav.lastCursor) ||
      !isSearchHash(nav.snapshotId) || !isSearchHash(nav.contentHash)) return false
  }
  if (Object.hasOwn(value, 'groups')) {
    if (value.state === 'unavailable' || value.total === null || !isSearchGroups(value.groups, value.total)) return false
  }
  if (value.state === 'unavailable') return coverage.indexedBooks === 0 && unavailable > 0 && value.total === null && value.items.length === 0 && value.nextCursor === null && value.indexGeneration === null
  if (value.total === null || value.indexGeneration === null || (value.nextCursor !== null && (value.items.length === 0 || value.total === value.items.length))) return false
  if (value.state === 'ready') return unavailable === 0 && (coverage.indexedBooks > 0 || (value.total === 0 && value.items.length === 0))
  return value.state === 'partial' && coverage.indexedBooks > 0 && unavailable > 0
}
