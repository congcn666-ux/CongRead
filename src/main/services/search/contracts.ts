import type { BookFormat } from '../../../shared/domain'
import type { Locator } from '../../../shared/locator'
import { isSearchField, isSearchHash, isSearchIdentifier, isSearchLocator, isSearchText,
  SEARCH_INDEX_VERSION, type SearchField } from '../../../shared/search'

export const SEARCH_CHUNK_LENGTH = 4096
export const SEARCH_CHUNK_OVERLAP = 128

/** Internal optimistic update: replace complete affected fields, never patch overlapping chunks in place. */
export interface SearchFieldUpdate {
  readonly bookId: string
  readonly contentHash: string
  readonly expectedContentHash: string
  readonly expectedGeneration: string
  readonly fields: readonly SearchField[]
}

interface SearchDocumentBase {
  readonly schemaVersion: 1
  readonly indexVersion: typeof SEARCH_INDEX_VERSION
  readonly id: string
  readonly bookId: string
  readonly contentHash: string
  readonly sourceId: string
  readonly field: SearchField
  readonly chunkIndex: number
  /** UTF-16 start within a logical adapter document, never a file-byte offset. */
  readonly sourceOffset: number
  /** Only hits starting here belong to this chunk; the rest is forward overlap. */
  readonly ownedLength: number
  readonly text: string
}
/** Main-only bounded chunk. The adapter's SearchDocument remains a logical, possibly long document. */
export type SearchDocument<F extends BookFormat = BookFormat> = {
  [Format in F]: SearchDocumentBase & { readonly format: Format; readonly locator: Extract<Locator, { format: Format }> }
}[F]

export function isSearchDocument(value: unknown): value is SearchDocument {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return false
  const document = value as Record<string, unknown>
  const keys = ['schemaVersion', 'indexVersion', 'id', 'bookId', 'contentHash', 'sourceId', 'field', 'format', 'locator', 'chunkIndex', 'sourceOffset', 'ownedLength', 'text']
  if (Object.keys(document).length !== keys.length || !Object.keys(document).every((key) => keys.includes(key)) ||
    document.schemaVersion !== 1 || document.indexVersion !== SEARCH_INDEX_VERSION || !isSearchIdentifier(document.id) ||
    !isSearchIdentifier(document.bookId) || !isSearchIdentifier(document.sourceId) || !isSearchHash(document.contentHash) ||
    !isSearchField(document.field) || !isSearchLocator(document.locator) || document.format !== document.locator.format ||
    ![document.chunkIndex, document.sourceOffset, document.ownedLength].every((number) => typeof number === 'number' && Number.isSafeInteger(number) && number >= 0) ||
    typeof document.text !== 'string' || document.text.length > SEARCH_CHUNK_LENGTH + SEARCH_CHUNK_OVERLAP ||
    !isSearchText(document.text)) return false
  const owned = document.ownedLength as number
  return owned > 0 && owned <= SEARCH_CHUNK_LENGTH && document.text.length >= owned &&
    document.text.length <= owned + SEARCH_CHUNK_OVERLAP && isSearchText(document.text.slice(0, owned)) &&
    Number.isSafeInteger((document.sourceOffset as number) + document.text.length)
}
