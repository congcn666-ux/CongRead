import type { BookFormat, BookStatus, TaskErrorCode } from '../domain'
import type { Locator } from '../locator'

export const SEARCH_SCHEMA_VERSION = 1 as const
export const SEARCH_INDEX_VERSION = 1 as const
export const MAX_SEARCH_QUERY_LENGTH = 128
export const MAX_SEARCH_PAGE_SIZE = 100
export const MAX_SEARCH_SNIPPET_LENGTH = 320
export const MAX_SEARCH_CURSOR_LENGTH = 512
export const MAX_SEARCH_FILTER_VALUES = 100
export const MAX_SEARCH_BOOK_GROUPS = 1_000
export const SEARCH_FIELDS = ['title', 'author', 'description', 'tag', 'chapter', 'body', 'bookmark', 'note'] as const
export type SearchField = (typeof SEARCH_FIELDS)[number]
export type SearchScope = { readonly kind: 'book'; readonly bookId: string } | { readonly kind: 'library' }

export interface SearchFilters {
  readonly fields: readonly SearchField[]
  readonly formats: readonly BookFormat[]
  readonly statuses: readonly BookStatus[]
  /** AND semantics: a book must contain every selected tag. An empty array means no tag constraint. */
  readonly tagIds: readonly string[]
  /** OR semantics: when non-empty, restricts results to listed books. Empty or omitted means no book constraint. */
  readonly bookIds?: readonly string[]
  readonly includeDeleted: boolean
}
export interface SearchQueryInput {
  readonly schemaVersion: typeof SEARCH_SCHEMA_VERSION
  readonly scope: SearchScope
  /** Literal substring, ASCII English case-insensitive; never SQL, regex, FTS syntax or HTML. */
  readonly keyword: string
  readonly cursor?: string | null
  readonly pageSize?: number
  readonly filters?: Partial<SearchFilters>
  readonly navigation?: true
}
export interface SearchQuery extends SearchQueryInput {
  readonly cursor: string | null
  readonly pageSize: number
  readonly filters: SearchFilters
  /** Stable tie-break order: bookId, field, sourceId, source-relative UTF-16 offset. */
  readonly sort: 'document-order'
}

export type SearchIndexState = 'unindexed' | 'queued' | 'indexing' | 'ready' | 'stale' | 'failed' | 'unsupported'
export interface SearchIndexStatus {
  readonly schemaVersion: typeof SEARCH_SCHEMA_VERSION
  readonly bookId: string
  readonly state: SearchIndexState
  readonly staleReason: 'content-changed' | 'facts-changed' | 'index-version' | null
  readonly contentHash: string
  readonly indexedContentHash: string | null
  readonly indexVersion: number | null
  readonly updatedAt: string | null
  readonly taskId: string | null
  readonly errorCode: TaskErrorCode | null
}
export interface SearchSnippet {
  /** Untrusted plain text; render as text nodes, never dangerouslySetInnerHTML. */
  readonly text: string
  /** Half-open UTF-16 range within text, not an FTS token position. */
  readonly highlight: { readonly start: number; readonly end: number }
}
export interface SearchHit {
  readonly id: string
  readonly bookId: string
  readonly sourceId: string
  readonly field: SearchField
  readonly locator: Locator
  /** Within the logical source document; use locator to navigate, not this local offset. */
  readonly matchOffset: number
  readonly matchLength: number
  readonly snippet: SearchSnippet
}
export interface SearchCoverage {
  readonly indexedBooks: number
  readonly pendingBooks: number
  readonly failedBooks: number
  readonly unsupportedBooks: number
}
export interface SearchBookGroup {
  readonly bookId: string
  readonly count: number
}
export interface SearchFieldGroup {
  readonly field: SearchField
  readonly count: number
}
export interface SearchGroups {
  readonly byBook: readonly SearchBookGroup[]
  readonly byField: readonly SearchFieldGroup[]
  readonly truncatedBooks: boolean
}
export interface SearchPage {
  readonly schemaVersion: typeof SEARCH_SCHEMA_VERSION
  readonly state: 'ready' | 'partial' | 'unavailable'
  readonly items: readonly SearchHit[]
  /** Exact occurrences in available indexes, not candidate chunks. null means no usable index. */
  readonly total: number | null
  readonly nextCursor: string | null
  /** Snapshot identity; cursors must bind this generation AND normalized query/filter/sort fingerprint. */
  readonly indexGeneration: string | null
  readonly coverage: SearchCoverage
  readonly groups?: SearchGroups
  readonly navigation?: {
    /** Zero-based ordinal within this exact query and facts snapshot. */
    readonly startIndex: number
    readonly previousCursor: string | null
    readonly lastCursor: string | null
    readonly snapshotId: string
    readonly contentHash: string
  }
}
