import { isSearchIndexStatus, isSearchPage, type SearchIndexStatus, type SearchPage, type SearchQueryInput } from '../../../shared/search'
import type { SearchBookFacts } from './query-book'
import type { LibraryBaseCoverage, LibraryQueryEntry } from './query-library'

interface QueryWorkerCapability {
  readonly schemaVersion: 1
  readonly filename: string
  readonly dev: string
  readonly ino: string
  readonly book: SearchBookFacts
}
export type QueryWorkerInput = QueryWorkerCapability & (
  | { readonly mode?: 'query'; readonly query: SearchQueryInput }
  | { readonly mode: 'status' }
)
export interface LibraryQueryWorkerInput {
  readonly schemaVersion: 1
  readonly mode: 'library'
  readonly query: SearchQueryInput
  readonly entries: readonly LibraryQueryEntry[]
  readonly baseCoverage: LibraryBaseCoverage
  readonly generation: string
}
export type QueryWorkerPayload = QueryWorkerInput | LibraryQueryWorkerInput
export type QueryWorkerMessage =
  | { readonly type: 'result'; readonly page: SearchPage; readonly status: SearchIndexStatus }
  | { readonly type: 'library-result'; readonly page: SearchPage }
  | { readonly type: 'status'; readonly status: SearchIndexStatus }
  | { readonly type: 'failed'; readonly code: 'INVALID_REQUEST' | 'STORAGE_FAILED' }

export function isQueryWorkerMessage(value: unknown): value is QueryWorkerMessage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const message = value as Record<string, unknown>, keys = Object.keys(message).sort().join(',')
  if (message.type === 'failed') return keys === 'code,type' && (message.code === 'INVALID_REQUEST' || message.code === 'STORAGE_FAILED')
  if (message.type === 'status') return keys === 'status,type' && isSearchIndexStatus(message.status)
  if (message.type === 'library-result') return keys === 'page,type' && isSearchPage(message.page)
  return message.type === 'result' && keys === 'page,status,type' && isSearchPage(message.page) && isSearchIndexStatus(message.status)
}
