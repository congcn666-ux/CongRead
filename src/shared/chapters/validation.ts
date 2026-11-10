import { isTaskId, isTaskSnapshot } from '../domain'
import { isTxtLocator } from '../locator'
import { MAX_CANONICAL_TEXT_UNITS } from '../models'
import { isSearchHash, isSearchText } from '../search'
import { MAX_CHAPTER_PAGE_SIZE, MAX_TXT_CHAPTERS, type ChapterItem, type ChapterLocateRequest,
  type ChapterPageRequest, type ChapterStatusRequest } from './contracts'

function record(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function keys(value: Record<string, unknown>, fields: readonly string[]): boolean {
  return Object.keys(value).length === fields.length && fields.every((field) => Object.hasOwn(value, field))
}

function integer(value: unknown, max: number, min = 0): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
}

function identifier(value: unknown): value is string {
  return isTaskId(value) && value.length <= 128 && value.trim() === value
}

function base(value: unknown): value is Record<string, unknown> & ChapterStatusRequest {
  return record(value) && value.schemaVersion === 1 && identifier(value.bookId)
}

export function chapterCursor(revision: string, order: number): string { return `${revision}:${order}` }

export function readChapterCursor(value: unknown): { revision: string; order: number } | null {
  if (typeof value !== 'string' || value.length > 70 || !/^[0-9a-f]{64}:(?:0|[1-9][0-9]{0,4})$/.test(value)) return null
  const revision = value.slice(0, 64), order = Number(value.slice(65))
  return integer(order, MAX_TXT_CHAPTERS - 1) ? { revision, order } : null
}

export function isChapterStatusRequest(value: unknown): value is ChapterStatusRequest {
  return base(value) && keys(value, ['schemaVersion', 'bookId'])
}

export function isChapterPageRequest(value: unknown): value is ChapterPageRequest {
  return base(value) && keys(value, ['schemaVersion', 'bookId', 'revision', 'cursor', 'pageSize']) &&
    isSearchHash(value.revision) && (value.cursor === null || readChapterCursor(value.cursor) !== null) &&
    integer(value.pageSize, MAX_CHAPTER_PAGE_SIZE, 1)
}

export function isChapterLocateRequest(value: unknown): value is ChapterLocateRequest {
  if (!base(value) || !keys(value, ['schemaVersion', 'bookId', 'revision', 'contentHash', 'locator']) ||
    !isSearchHash(value.revision) || !isSearchHash(value.contentHash) || !record(value.locator) ||
    !isTxtLocator(value.locator) || !integer(value.locator.offset, MAX_CANONICAL_TEXT_UNITS)) return false
  const { quote } = value.locator
  return quote === undefined || (record(quote) && quote.exact.length <= 1000 &&
    (quote.prefix?.length ?? 0) <= 1000 && (quote.suffix?.length ?? 0) <= 1000)
}

function chapterId(value: unknown): value is string {
  return typeof value === 'string' && value.length === 72 && /^chapter:[0-9a-f]{64}$/.test(value)
}

function item(value: unknown): value is ChapterItem {
  return record(value) && keys(value, ['id', 'parentId', 'title', 'level', 'order', 'start', 'end']) &&
    chapterId(value.id) && ((value.level === 0 && value.parentId === null) ||
      (value.level === 1 && chapterId(value.parentId) && value.parentId !== value.id)) &&
    typeof value.title === 'string' && value.title.length > 0 && value.title.length <= 64 &&
    value.title.trim() === value.title && !/[\u0000-\u0008\u000a-\u001f\u007f]/u.test(value.title) &&
    isSearchText(value.title) && integer(value.order, MAX_TXT_CHAPTERS - 1) &&
    record(value.start) && keys(value.start, ['schemaVersion', 'format', 'offset']) && isTxtLocator(value.start) &&
    record(value.end) && keys(value.end, ['schemaVersion', 'format', 'offset']) && isTxtLocator(value.end) &&
    value.start.offset < value.end.offset && integer(value.end.offset, MAX_CANONICAL_TEXT_UNITS)
}

export function chapterStatusMatches(value: unknown, request: ChapterStatusRequest): boolean {
  if (!base(value) || value.bookId !== request.bookId || !keys(value, ['schemaVersion', 'bookId', 'facts', 'task']) ||
    !record(value.facts)) return false
  const { facts, task } = value
  if (facts.state === 'unsupported') return keys(facts, ['state', 'reason']) &&
    (facts.reason === 'legacy' || facts.reason === 'format') && task === null
  if (!isSearchHash(facts.contentHash) || !integer(facts.contentLength, MAX_CANONICAL_TEXT_UNITS) ||
    !(task === null || (isTaskSnapshot(task) && task.type === 'analyze'))) return false
  if (facts.state === 'ready') return keys(facts, ['state', 'contentHash', 'contentLength', 'revision', 'visibleCount']) &&
    isSearchHash(facts.revision) && integer(facts.visibleCount, MAX_TXT_CHAPTERS)
  return (facts.state === 'stale' || facts.state === 'unanalysed') && keys(facts, ['state', 'contentHash', 'contentLength'])
}

export function chapterPageMatches(value: unknown, request: ChapterPageRequest): boolean {
  if (!base(value) || value.bookId !== request.bookId || value.revision !== request.revision ||
    !keys(value, ['schemaVersion', 'bookId', 'revision', 'items', 'nextCursor']) ||
    !Array.isArray(value.items) || value.items.length > request.pageSize) return false
  const cursor = readChapterCursor(request.cursor)
  if (cursor && cursor.revision !== request.revision) return false
  const ids = new Set<string>()
  let previousOrder = cursor?.order ?? -1, previousStart = -1
  for (const chapter of value.items) {
    if (!item(chapter) || ids.has(chapter.id) || chapter.order <= previousOrder || chapter.start.offset <= previousStart) return false
    ids.add(chapter.id)
    previousOrder = chapter.order
    previousStart = chapter.start.offset
  }
  return value.nextCursor === null || (value.items.length === request.pageSize &&
    value.nextCursor === chapterCursor(request.revision, previousOrder))
}

export function chapterLocationMatches(value: unknown, request: ChapterLocateRequest): boolean {
  if (!base(value) || value.bookId !== request.bookId || value.revision !== request.revision ||
    !keys(value, ['schemaVersion', 'bookId', 'revision', 'chapter'])) return false
  return value.chapter === null || (item(value.chapter) && value.chapter.start.offset <= request.locator.offset &&
    request.locator.offset <= value.chapter.end.offset)
}

export function hiddenCursor(revision: string, offset: number): string { return `${revision}:${offset}` }
export function readHiddenCursor(value: unknown): { revision: string; offset: number } | null {
  if (typeof value !== 'string' || value.length > 76 || !/^[0-9a-f]{64}:(?:0|[1-9][0-9]{0,9})$/.test(value)) return null
  const offset = Number(value.slice(65))
  return integer(offset, MAX_CANONICAL_TEXT_UNITS - 1) ? { revision: value.slice(0, 64), offset } : null
}
export function isChapterHideRequest(value: unknown): value is import('./contracts').ChapterHideRequest {
  return base(value) && keys(value, ['schemaVersion', 'bookId', 'contentHash', 'revision', 'hiddenRevision', 'chapterId']) &&
    isSearchHash(value.contentHash) && isSearchHash(value.revision) && isSearchHash(value.hiddenRevision) && chapterId(value.chapterId)
}
export function isChapterHiddenPageRequest(value: unknown): value is import('./contracts').ChapterHiddenPageRequest {
  return base(value) && keys(value, ['schemaVersion', 'bookId', 'revision', 'cursor', 'pageSize']) &&
    isSearchHash(value.revision) && (value.cursor === null || readHiddenCursor(value.cursor) !== null) && integer(value.pageSize, MAX_CHAPTER_PAGE_SIZE, 1)
}
export function isChapterRestoreRequest(value: unknown): value is import('./contracts').ChapterRestoreRequest {
  return base(value) && keys(value, ['schemaVersion', 'bookId', 'revision', 'startOffset']) &&
    isSearchHash(value.revision) && integer(value.startOffset, MAX_CANONICAL_TEXT_UNITS - 1)
}
export function hiddenStatusMatches(value: unknown, request: ChapterStatusRequest): boolean {
  return base(value) && keys(value, ['schemaVersion', 'bookId', 'contentHash', 'contentLength', 'revision', 'count']) &&
    value.bookId === request.bookId && isSearchHash(value.contentHash) && integer(value.contentLength, MAX_CANONICAL_TEXT_UNITS) &&
    isSearchHash(value.revision) && integer(value.count, 100000)
}
export function hiddenPageMatches(value: unknown, request: import('./contracts').ChapterHiddenPageRequest): boolean {
  if (!base(value) || !keys(value, ['schemaVersion', 'bookId', 'revision', 'items', 'nextCursor']) ||
    value.bookId !== request.bookId || value.revision !== request.revision || !Array.isArray(value.items) || value.items.length > request.pageSize) return false
  const cursor = readHiddenCursor(request.cursor)
  if (cursor && cursor.revision !== request.revision) return false
  let previous = cursor?.offset ?? -1
  for (const choice of value.items) {
    if (!record(choice) || !keys(choice, ['startOffset', 'title', 'recognized']) || typeof choice.recognized !== 'boolean' || !integer(choice.startOffset, MAX_CANONICAL_TEXT_UNITS - 1) ||
      choice.startOffset <= previous || typeof choice.title !== 'string' || !choice.title.length || choice.title.length > 64 ||
      choice.title.trim() !== choice.title || !isSearchText(choice.title) || /[\u0000-\u0008\u000a-\u001f\u007f]/u.test(choice.title)) return false
    previous = choice.startOffset
  }
  return value.nextCursor === null || (value.items.length === request.pageSize && value.nextCursor === hiddenCursor(request.revision, previous))
}
export function chapterMutationMatches(value: unknown, request: ChapterStatusRequest): boolean {
  return base(value) && keys(value, ['schemaVersion', 'bookId', 'accepted']) && value.bookId === request.bookId && value.accepted === true
}
