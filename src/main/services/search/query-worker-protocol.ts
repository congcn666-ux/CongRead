import { isSearchIndexStatus, isSearchPage, type SearchIndexStatus, type SearchPage, type SearchQueryInput } from '../../../shared/search'
import type { SearchBookFacts } from './query-book'

export interface QueryWorkerInput {
  readonly schemaVersion: 1
  readonly filename: string
  readonly dev: string
  readonly ino: string
  readonly book: SearchBookFacts
  readonly query: SearchQueryInput
}
export type QueryWorkerMessage =
  | { readonly type: 'result'; readonly page: SearchPage; readonly status: SearchIndexStatus }
  | { readonly type: 'failed'; readonly code: 'INVALID_REQUEST' | 'STORAGE_FAILED' }

export function isQueryWorkerMessage(value: unknown): value is QueryWorkerMessage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const message = value as Record<string, unknown>, keys = Object.keys(message).sort().join(',')
  if (message.type === 'failed') return keys === 'code,type' && (message.code === 'INVALID_REQUEST' || message.code === 'STORAGE_FAILED')
  return message.type === 'result' && keys === 'page,status,type' && isSearchPage(message.page) && isSearchIndexStatus(message.status)
}
