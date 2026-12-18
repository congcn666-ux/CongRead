import type { SearchDocument as LogicalDocument } from '../../formats/contracts'
import type { SearchField } from '../../../shared/search'
import { MAX_BOOK_BYTES } from '../../../shared/models'
import type { SearchFieldUpdate } from './contracts'
import type { ChapterSearchSources } from './chapter-sources'

export interface IndexExpectedFacts {
  readonly title: string
  readonly contentLength: number
  readonly chapterRevision?: string
  readonly chapters?: readonly { readonly id: string; readonly title: string; readonly offset: number }[]
  /** Absent for legacy sources. An empty list requires the note field to be empty. */
  readonly tags?: readonly { readonly id: string; readonly text: string }[]
  readonly author?: string | null
  readonly bookmarks?: readonly { readonly id: string; readonly text: string; readonly offset: number }[]
  readonly marks?: readonly { readonly id: string; readonly text: string; readonly offset: number }[]
}

export function indexExpectedFacts(title: string, contentLength: number, sources?: ChapterSearchSources): IndexExpectedFacts {
  if (!sources) return { title, contentLength }
  return { title, contentLength, chapterRevision: sources.revision,
    chapters: sources.documents.map(({ source }) => ({ id: source.id, title: source.text, offset: source.locator.offset })),
    ...(sources.author === undefined ? {} : { author: sources.author[0]?.source.text ?? null }),
    ...(sources.tags === undefined ? {} : { tags: sources.tags.map(({ source }) => ({ id: source.id, text: source.text })) }),
    ...(sources.bookmarks === undefined ? {} : {
      bookmarks: sources.bookmarks.map(({ source }) => ({ id: source.id, text: source.text, offset: source.locator.offset })),
    }),
    ...(sources.marks === undefined ? {} : {
      marks: sources.marks.map(({ source }) => ({ id: source.id, text: source.text, offset: source.locator.offset })),
    }) }
}

export interface IndexWorkerInput {
  readonly schemaVersion: 1
  readonly filename: string
  readonly dev: string
  readonly ino: string
  readonly bookId: string
  readonly contentHash: string
  /** Revision of committed chapter and annotation sources, absent for legacy/body-only callers. */
  readonly chapterRevision?: string
  readonly documents: readonly { readonly field: SearchField; readonly source: LogicalDocument<'txt' | 'epub'> }[]
  readonly cancellation: SharedArrayBuffer
  readonly update?: SearchFieldUpdate
  readonly mode?: 'build' | 'integrity'
  readonly expectedFacts?: IndexExpectedFacts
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
