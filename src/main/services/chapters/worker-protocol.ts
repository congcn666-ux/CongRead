import { normalizeImportPath } from '../import/source'
import { MAX_BOOK_BYTES } from '../../../shared/models'
import type { TxtChapterOutline } from './outline'
import { chapterInteger, chapterKeys, chapterRecord, isChapterGeneration, isChapterHash, parseTxtChapterOutline } from './outline-validation'
import { AppError } from '../errors'

export const MAX_CHAPTER_CANONICAL_BYTES = 4 * MAX_BOOK_BYTES
export interface ChapterWorkerInput {
  readonly schemaVersion: 1; readonly userData: string; readonly bookId: string; readonly contentHash: string
  readonly contentLength: number; readonly cancellation: SharedArrayBuffer
}
export interface ChapterSourceIdentity {
  readonly dev: string; readonly ino: string; readonly size: number; readonly mtimeNs: string; readonly ctimeNs: string
  readonly folderDev: string; readonly folderIno: string
}
export interface ChapterWorkerResult {
  readonly bookId: string; readonly contentHash: string; readonly outline: TxtChapterOutline; readonly source: ChapterSourceIdentity
}
export type ChapterWorkerMessage =
  | { readonly type: 'progress'; readonly completedUnits: number; readonly totalUnits: number }
  | { readonly type: 'complete'; readonly result: ChapterWorkerResult }
  | { readonly type: 'cancelled' | 'failed' }

function invalid(): never { throw new AppError('INVALID_REQUEST', '章节线程协议无效。') }
function identityPart(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 30 && value.trim() === value && /^(0|[1-9][0-9]*)$/.test(value)
}
export function parseChapterWorkerInput(value: unknown): ChapterWorkerInput {
  if (!chapterRecord(value) || !chapterKeys(value, ['schemaVersion', 'userData', 'bookId', 'contentHash', 'contentLength', 'cancellation']) ||
    value.schemaVersion !== 1 || typeof value.userData !== 'string' || normalizeImportPath(value.userData) !== value.userData ||
    !isChapterGeneration(value.bookId) || !isChapterHash(value.contentHash) || !chapterInteger(value.contentLength, MAX_BOOK_BYTES * 2) ||
    !(value.cancellation instanceof SharedArrayBuffer) || value.cancellation.byteLength !== 4) invalid()
  return Object.freeze({ schemaVersion: 1, userData: value.userData, bookId: value.bookId, contentHash: value.contentHash,
    contentLength: value.contentLength, cancellation: value.cancellation })
}
export function parseChapterWorkerMessage(value: unknown): ChapterWorkerMessage {
  if (!chapterRecord(value)) invalid()
  if ((value.type === 'cancelled' || value.type === 'failed') && chapterKeys(value, ['type'])) return Object.freeze({ type: value.type })
  if (value.type === 'progress' && chapterKeys(value, ['type', 'completedUnits', 'totalUnits']) &&
    chapterInteger(value.totalUnits, MAX_BOOK_BYTES * 4, 1) && chapterInteger(value.completedUnits, value.totalUnits)) {
    return Object.freeze({ type: 'progress', completedUnits: value.completedUnits, totalUnits: value.totalUnits })
  }
  if (value.type !== 'complete' || !chapterKeys(value, ['type', 'result']) || !chapterRecord(value.result) ||
    !chapterKeys(value.result, ['bookId', 'contentHash', 'outline', 'source']) ||
    !isChapterGeneration(value.result.bookId) || !isChapterHash(value.result.contentHash) || !chapterRecord(value.result.source)) invalid()
  const source = value.result.source
  if (!chapterKeys(source, ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs', 'folderDev', 'folderIno']) ||
    !identityPart(source.dev) || !identityPart(source.ino) || !identityPart(source.mtimeNs) || !identityPart(source.ctimeNs) ||
    !identityPart(source.folderDev) || !identityPart(source.folderIno) || !chapterInteger(source.size, MAX_CHAPTER_CANONICAL_BYTES)) invalid()
  return Object.freeze({ type: 'complete', result: Object.freeze({ bookId: value.result.bookId, contentHash: value.result.contentHash,
    outline: parseTxtChapterOutline(value.result.outline), source: Object.freeze({ dev: source.dev, ino: source.ino, size: source.size,
      mtimeNs: source.mtimeNs, ctimeNs: source.ctimeNs, folderDev: source.folderDev, folderIno: source.folderIno }) }) })
}
