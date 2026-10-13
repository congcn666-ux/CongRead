import type { SearchDocument as LogicalDocument } from '../../formats/contracts'
import type { SearchField } from '../../../shared/search'
import { MAX_BOOK_BYTES } from '../../../shared/models'
import type { SearchFieldUpdate } from './contracts'

export interface IndexWorkerInput {
  readonly schemaVersion: 1
  readonly filename: string
  readonly dev: string
  readonly ino: string
  readonly bookId: string
  readonly contentHash: string
  /** Revision of committed visible chapter sources; absent only for legacy/body-only callers. */
  readonly chapterRevision?: string
  readonly documents: readonly { readonly field: SearchField; readonly source: LogicalDocument<'txt'> }[]
  readonly cancellation: SharedArrayBuffer
  readonly update?: SearchFieldUpdate
  readonly mode?: 'build' | 'integrity'
  readonly expectedFacts?: { readonly title: string; readonly contentLength: number;
    readonly chapterRevision?: string
    readonly chapters?: readonly { readonly id: string; readonly title: string; readonly offset: number }[] }
}
export type IndexWorkerMessage =
  | { readonly type: 'progress'; readonly completedUnits: number; readonly totalUnits: number }
  | { readonly type: 'complete' }
  | { readonly type: 'cancelled' }
  | { readonly type: 'failed' }

export function isIndexWorkerMessage(value: unknown): value is IndexWorkerMessage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const message = value as Record<string, unknown>, keys = Object.keys(message)
  if (message.type === 'complete' || message.type === 'cancelled' || message.type === 'failed') return keys.length === 1
  return message.type === 'progress' && keys.length === 3 && keys.every((key) => ['type', 'completedUnits', 'totalUnits'].includes(key)) &&
    typeof message.completedUnits === 'number' && Number.isSafeInteger(message.completedUnits) && message.completedUnits >= 0 &&
    typeof message.totalUnits === 'number' && Number.isSafeInteger(message.totalUnits) &&
    message.totalUnits <= 4 * MAX_BOOK_BYTES && message.totalUnits >= message.completedUnits
}
