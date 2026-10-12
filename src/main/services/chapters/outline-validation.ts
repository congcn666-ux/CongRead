import { createTxtLocator, isTxtLocatorWithinBounds, type TxtLocator } from '../../../shared/locator'
import { MAX_BOOK_BYTES } from '../../../shared/models'
import { isSearchHash, isSearchText } from '../../../shared/search'
import { AppError } from '../errors'
import { MAX_TXT_CHAPTERS, type TxtChapterOutline, type TxtChapterOutlineEntry } from './outline'

export function chapterRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}
export function chapterKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value)
  return actual.length === keys.length && actual.every((key) => keys.includes(key))
}
export function chapterInteger(value: unknown, maximum: number, minimum = 0): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum && value <= maximum
}
export function isChapterGeneration(value: unknown): value is string {
  return typeof value === 'string' && value.length === 36 && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)
}
export function isChapterHash(value: unknown): value is string { return isSearchHash(value) && value.length === 64 }
export function isChapterTitle(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 64 && value.trim() === value &&
    !/[\u0000-\u0008\u000a-\u001f\u007f]/u.test(value) && isSearchText(value)
}
export function isChapterLocator(value: unknown, length: number): value is TxtLocator {
  return chapterRecord(value) && chapterKeys(value, ['schemaVersion', 'format', 'offset']) && isTxtLocatorWithinBounds(value, length)
}
function invalid(): never { throw new AppError('INVALID_REQUEST', '章节分析结果无效。') }

/** Detach and bound a worker/persistence result before any transaction. Never trust TS types. */
export function parseTxtChapterOutline(value: unknown): TxtChapterOutline {
  if (!chapterRecord(value) || !chapterKeys(value, ['ruleVersion', 'contentLength', 'chapters']) ||
    !chapterInteger(value.ruleVersion, 0x7fffffff, 1) || !chapterInteger(value.contentLength, MAX_BOOK_BYTES * 2) ||
    !Array.isArray(value.chapters) || value.chapters.length > MAX_TXT_CHAPTERS) invalid()
  const contentLength = value.contentLength, chapters: TxtChapterOutlineEntry[] = [], open: TxtChapterOutlineEntry[] = []
  let volumeOrder: number | null = null, previousStart = -1
  for (let order = 0; order < value.chapters.length; order += 1) {
    const entry: unknown = value.chapters[order]
    if (!chapterRecord(entry) || !chapterKeys(entry, ['title', 'kind', 'number', 'level', 'order', 'parentOrder', 'start', 'end']) ||
      !isChapterTitle(entry.title) || !(entry.kind === 'chapter' || entry.kind === 'episode' || entry.kind === 'volume') ||
      !chapterInteger(entry.number, 999999, 1) || entry.order !== order ||
      !isChapterLocator(entry.start, contentLength) || !isChapterLocator(entry.end, contentLength) ||
      entry.start.offset <= previousStart || entry.end.offset <= entry.start.offset) invalid()
    if (entry.kind === 'volume') volumeOrder = order
    const parentOrder = entry.kind === 'volume' ? null : volumeOrder, level = parentOrder === null ? 0 : 1
    if (entry.level !== level || entry.parentOrder !== parentOrder) invalid()
    while (open.length && open.at(-1)!.level >= level) {
      if (open.pop()!.end.offset !== entry.start.offset) invalid()
    }
    const copied = Object.freeze({ title: entry.title, kind: entry.kind as TxtChapterOutlineEntry['kind'], number: entry.number,
      level, order, parentOrder, start: Object.freeze(createTxtLocator(entry.start.offset, contentLength)),
      end: Object.freeze(createTxtLocator(entry.end.offset, contentLength)) })
    chapters.push(copied); open.push(copied); previousStart = entry.start.offset
  }
  if (open.some((entry) => entry.end.offset !== contentLength)) invalid()
  return Object.freeze({ ruleVersion: value.ruleVersion, contentLength, chapters: Object.freeze(chapters) })
}
