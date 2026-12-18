import { createHash } from 'node:crypto'
import { MAX_CANONICAL_TEXT_BYTES, MAX_CANONICAL_TEXT_UNITS } from '../../../shared/models'
import { createTxtLocator } from '../../../shared/locator'
import { isSearchField, isSearchHash, isSearchIdentifier, isSearchLocator, isSearchText, type SearchField } from '../../../shared/search'
import type { SearchDocument as LogicalDocument } from '../../formats/contracts'
import { AppError } from '../errors'
import { SEARCH_CHUNK_LENGTH, SEARCH_CHUNK_OVERLAP, type SearchDocument } from './contracts'

export interface ChunkOptions {
  readonly field?: SearchField
  readonly signal?: AbortSignal
  readonly reportProgress?: (completedUnits: number, totalUnits: number) => void
}
function boundary(text: string, offset: number): number {
  const code = text.charCodeAt(offset)
  return code >= 0xdc00 && code <= 0xdfff ? offset - 1 : offset
}
function check(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new AppError('CANCELLED', '索引任务已取消。')
}

export function *chunkEpubDocument(source: LogicalDocument<'epub'>, contentHash: string,
  options: ChunkOptions = {}): Iterable<SearchDocument<'epub'>> {
  check(options.signal)
  const field = options.field ?? 'body'
  if (!source || !isSearchIdentifier(source.id) || !isSearchIdentifier(source.bookId) ||
    !isSearchHash(contentHash) || !isSearchField(field) || !isSearchLocator(source.locator) || source.locator.format !== 'epub' ||
    typeof source.text !== 'string' || source.text.length > MAX_CANONICAL_TEXT_UNITS || Buffer.byteLength(source.text, 'utf8') > MAX_CANONICAL_TEXT_BYTES ||
    !isSearchText(source.text)) {
    throw new AppError('INVALID_REQUEST', '搜索分块输入无效。')
  }
  const text = source.text, bookId = source.bookId, sourceId = source.id
  const locator = Object.freeze({ ...source.locator,
    ...(source.locator.quote ? { quote: Object.freeze({ ...source.locator.quote }) } : {}) })
  options.reportProgress?.(0, text.length)
  let index = 0
  for (let start = 0; start < text.length;) {
    check(options.signal)
    const end = boundary(text, Math.min(text.length, start + SEARCH_CHUNK_LENGTH))
    const overlapEnd = boundary(text, Math.min(text.length, end + SEARCH_CHUNK_OVERLAP))
    const id = createHash('sha256').update(JSON.stringify([bookId, field, sourceId, index])).digest('hex')
    yield Object.freeze({ schemaVersion: 1, indexVersion: 1, id, bookId, contentHash, sourceId, field, format: 'epub',
      chunkIndex: index++, sourceOffset: start, ownedLength: end - start, text: text.slice(start, overlapEnd), locator })
    check(options.signal)
    options.reportProgress?.(end, text.length)
    start = end
  }
  check(options.signal)
}

export function *chunkLogicalDocument(source: LogicalDocument<'txt' | 'epub'>, contentHash: string,
  options: ChunkOptions = {}): Iterable<SearchDocument<'txt' | 'epub'>> {
  if (source.locator.format === 'epub') {
    yield* chunkEpubDocument(source as LogicalDocument<'epub'>, contentHash, options)
    return
  }
  yield* chunkTxtDocument(source as LogicalDocument<'txt'>, contentHash, options)
}

/** Main/worker only: logical TXT -> bounded cache chunks. Never changes source text or facts. */
export function *chunkTxtDocument(source: LogicalDocument<'txt'>, contentHash: string,
  options: ChunkOptions = {}): Iterable<SearchDocument<'txt'>> {
  check(options.signal)
  const field = options.field ?? 'body'
  if (!source || !isSearchIdentifier(source.id) || !isSearchIdentifier(source.bookId) ||
    !isSearchHash(contentHash) || !isSearchField(field) || !isSearchLocator(source.locator) || source.locator.format !== 'txt' ||
    typeof source.text !== 'string' || source.text.length > MAX_CANONICAL_TEXT_UNITS || Buffer.byteLength(source.text, 'utf8') > MAX_CANONICAL_TEXT_BYTES ||
    !isSearchText(source.text) || !Number.isSafeInteger(source.locator.offset + source.text.length)) {
    throw new AppError('INVALID_REQUEST', '搜索分块输入无效。')
  }
  // Snapshot all mutable caller-owned inputs before the first yield.
  const text = source.text, bookId = source.bookId, sourceId = source.id, base = source.locator.offset
  const locator = Object.freeze({ ...source.locator,
    ...(source.locator.quote ? { quote: Object.freeze({ ...source.locator.quote }) } : {}) })
  options.reportProgress?.(0, text.length)
  let index = 0
  for (let start = 0; start < text.length;) {
    check(options.signal)
    const end = boundary(text, Math.min(text.length, start + SEARCH_CHUNK_LENGTH))
    const overlapEnd = boundary(text, Math.min(text.length, end + SEARCH_CHUNK_OVERLAP))
    const id = createHash('sha256').update(JSON.stringify([bookId, field, sourceId, index])).digest('hex')
    yield Object.freeze({ schemaVersion: 1, indexVersion: 1, id, bookId, contentHash, sourceId, field, format: 'txt',
      chunkIndex: index++, sourceOffset: start, ownedLength: end - start, text: text.slice(start, overlapEnd),
      locator: field === 'body' ? Object.freeze(createTxtLocator(base + start, base + text.length)) : locator })
    check(options.signal)
    options.reportProgress?.(end, text.length)
    start = end
  }
  check(options.signal)
}
