import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { MAX_CHAPTER_PAGE_SIZE } from '../../shared/chapters/contracts'
import { isBookFormat, isTaskId, type BookFormat } from '../../shared/domain'
import { MAX_BOOK_BYTES } from '../../shared/models'
import { createTxtLocator, type TxtLocator } from '../../shared/locator'
import { AppError } from '../services/errors'
import { MAX_TXT_CHAPTERS, type TxtChapterOutline } from '../services/chapters/outline'
import { TXT_CHAPTER_RULE_VERSION } from '../services/chapters/scoring'
import { chapterInteger, chapterKeys, chapterRecord, isChapterGeneration, isChapterHash, isChapterLocator, isChapterTitle,
  parseTxtChapterOutline } from '../services/chapters/outline-validation'
import { DatabaseConnection, StorageError } from './connection'
import { hiddenChoice, hiddenState, HIDDEN_CHOICE_SELECT, MAX_HIDDEN_CHAPTER_CHOICES,
  type ChapterHiddenState, type HiddenChapterChoice } from './chapter-hidden-facts'

export { MAX_CHAPTER_PAGE_SIZE }
export interface ChapterAnalysisState {
  readonly contentHash: string; readonly contentLength: number; readonly ruleVersion: number
  readonly generation: string; readonly chapterCount: number; readonly updatedAt: string
}
interface BookContentFacts {
  readonly bookId: string; readonly format: BookFormat; readonly contentHash: string
  readonly contentLength: number; readonly deletedAt: string | null
}
export interface ChapterBookSnapshot extends BookContentFacts {
  readonly analysis: ChapterAnalysisState | null
  readonly state: 'unanalysed' | 'ready' | 'stale' | 'unsupported'
}
export interface StoredTxtChapter {
  readonly id: string; readonly bookId: string; readonly parentId: string | null; readonly title: string
  readonly level: 0 | 1; readonly order: number; readonly start: TxtLocator; readonly end: TxtLocator
  readonly ruleVersion: number; readonly hidden: boolean
}
export interface ChapterPageRequest {
  readonly afterOrder: number | null; readonly limit: number; readonly includeHidden: boolean
  readonly expectedGeneration: string | null
}
export interface ChapterPage {
  readonly generation: string | null; readonly items: readonly StoredTxtChapter[]; readonly nextOrder: number | null
}
export interface ReplaceTxtChaptersInput {
  readonly bookId: string; readonly contentHash: string; readonly expectedGeneration: string | null
  readonly generation: string; readonly outline: TxtChapterOutline
}
export interface HiddenChapterSnapshot extends ChapterHiddenState {
  readonly book: ChapterBookSnapshot
  readonly matchingChoices: number
}
export interface HiddenChapterPageRequest {
  readonly contentHash: string; readonly afterOffset: number | null; readonly limit: number
  readonly expectedRevision: number; readonly expectedGeneration: string | null
}
export interface HiddenChapterPage extends HiddenChapterSnapshot {
  readonly items: readonly (HiddenChapterChoice & { readonly recognized: boolean })[]; readonly nextOffset: number | null
}
interface HiddenMutation {
  readonly bookId: string; readonly contentHash: string
  readonly expectedRevision: number; readonly expectedGeneration: string | null
}
export interface HideChapterInput extends HiddenMutation { readonly chapterId: string }
export interface RestoreHiddenChapterInput extends HiddenMutation { readonly startOffset: number }
export interface ChapterVisibilityContext {
  readonly book: ChapterBookSnapshot; readonly hidden: ChapterHiddenState; readonly items: readonly StoredTxtChapter[]
}
export type AssertChapterVisibility = (current: ChapterVisibilityContext) => void

function invalid(): never { throw new AppError('INVALID_REQUEST', '章节存储请求无效。') }
function corrupt(): never { throw new StorageError('CORRUPT') }
export class ChapterFactsConflict extends AppError {
  constructor() { super('STORAGE_FAILED', '章节事实或代次已变更，请重新分析。') }
}
function conflict(): never { throw new ChapterFactsConflict() }
function identifier(value: unknown): value is string { return isTaskId(value) && value.length <= 128 && value.trim() === value }
function timestamp(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 32 && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value
}
function nullableGeneration(value: unknown): value is string | null { return value === null || isChapterGeneration(value) }
const STATE_SELECT = `SELECT locator_format AS format, content_hash AS contentHash, content_length AS contentLength,
  rule_version AS ruleVersion, generation, chapter_count AS chapterCount, updated_at AS updatedAt
  FROM chapter_analyses WHERE book_id = ?`

function analysisState(row: unknown): ChapterAnalysisState | null {
  if (row === undefined) return null
  if (!chapterRecord(row) || !chapterKeys(row, ['format', 'contentHash', 'contentLength', 'ruleVersion', 'generation', 'chapterCount', 'updatedAt']) ||
    row.format !== 'txt' || !isChapterHash(row.contentHash) || !chapterInteger(row.contentLength, MAX_BOOK_BYTES * 2) ||
    !chapterInteger(row.ruleVersion, 0x7fffffff, 1) || !isChapterGeneration(row.generation) ||
    !chapterInteger(row.chapterCount, MAX_TXT_CHAPTERS) || !timestamp(row.updatedAt)) corrupt()
  return Object.freeze({ contentHash: row.contentHash, contentLength: row.contentLength, ruleVersion: row.ruleVersion,
    generation: row.generation, chapterCount: row.chapterCount, updatedAt: row.updatedAt })
}
export function readBookContentFacts(database: DatabaseSync, bookId: string): BookContentFacts {
  const row = database.prepare('SELECT id, format, content_hash AS contentHash, content_length AS contentLength, deleted_at AS deletedAt FROM books WHERE id = ?').get(bookId)
  if (row === undefined) throw new AppError('BOOK_NOT_FOUND', '这本书已不在书架中。')
  if (!isBookFormat(row.format) || row.id !== bookId || !isChapterHash(row.contentHash) ||
    !chapterInteger(row.contentLength, MAX_BOOK_BYTES * 2) || !(row.deletedAt === null || timestamp(row.deletedAt))) corrupt()
  return { bookId, format: row.format, contentHash: row.contentHash, contentLength: row.contentLength, deletedAt: row.deletedAt }
}
function snapshot(database: DatabaseSync, bookId: string): ChapterBookSnapshot {
  const book = readBookContentFacts(database, bookId)
  const analysis = analysisState(database.prepare(STATE_SELECT).get(bookId))
  if (book.format !== 'txt' && analysis !== null) corrupt()
  if (analysis) {
    const count = database.prepare('SELECT count(*) AS n FROM (SELECT 1 FROM chapters WHERE book_id = ? LIMIT ?)')
      .get(bookId, MAX_TXT_CHAPTERS + 1)?.n
    if (count !== analysis.chapterCount) corrupt()
  }
  const state = book.format !== 'txt' || book.deletedAt !== null ? 'unsupported' : analysis === null ? 'unanalysed'
    : analysis.contentHash !== book.contentHash || analysis.contentLength !== book.contentLength || analysis.ruleVersion !== TXT_CHAPTER_RULE_VERSION ? 'stale' : 'ready'
  return Object.freeze({ ...book, analysis, state })
}
/** Same content and start position retain identity across rule/title/parent/order changes. */
export function createTxtChapterId(bookId: string, contentHash: string, offset: number): string {
  if (!identifier(bookId) || !isChapterHash(contentHash) || !chapterInteger(offset, MAX_BOOK_BYTES * 2)) invalid()
  return 'chapter:' + createHash('sha256').update(JSON.stringify([bookId, contentHash, offset])).digest('hex')
}

function storedChapter(row: unknown, book: ChapterBookSnapshot): StoredTxtChapter {
  const analysis = book.analysis
  if (!analysis || !chapterRecord(row) ||
    !chapterKeys(row, ['id', 'parentId', 'title', 'level', 'order', 'schemaVersion', 'format', 'startJson', 'endJson', 'ruleVersion', 'hidden', 'parentValid']) ||
    !identifier(row.id) || !isChapterTitle(row.title) || !chapterInteger(row.order, MAX_TXT_CHAPTERS - 1) ||
    !((row.level === 0 && row.parentId === null) || (row.level === 1 && identifier(row.parentId))) ||
    row.schemaVersion !== 1 || row.format !== 'txt' || row.ruleVersion !== analysis.ruleVersion ||
    !(row.hidden === 0 || row.hidden === 1) || row.parentValid !== 1 ||
    typeof row.startJson !== 'string' || row.startJson.length > 128 || typeof row.endJson !== 'string' || row.endJson.length > 128) corrupt()
  let start: unknown, end: unknown
  try { start = JSON.parse(row.startJson); end = JSON.parse(row.endJson) } catch { return corrupt() }
  if (!isChapterLocator(start, analysis.contentLength) || !isChapterLocator(end, analysis.contentLength) || end.offset <= start.offset ||
    row.id !== createTxtChapterId(book.bookId, analysis.contentHash, start.offset)) corrupt()
  return Object.freeze({ id: row.id, bookId: book.bookId, parentId: row.parentId, title: row.title, level: row.level,
    order: row.order, start: Object.freeze(createTxtLocator(start.offset, analysis.contentLength)),
    end: Object.freeze(createTxtLocator(end.offset, analysis.contentLength)), ruleVersion: analysis.ruleVersion, hidden: row.hidden === 1 })
}

function readChapters(database: DatabaseSync, book: ChapterBookSnapshot, afterOrder: number | null, includeHidden: boolean,
  limit: number): StoredTxtChapter[] {
  return database.prepare(`SELECT c.id, c.parent_id AS parentId, c.title, c.level, c.sort_order AS "order",
    c.locator_schema_version AS schemaVersion, c.locator_format AS format,
    CASE WHEN length(c.start_locator_json) <= 128 THEN c.start_locator_json END AS startJson,
    CASE WHEN length(c.end_locator_json) <= 128 THEN c.end_locator_json END AS endJson,
    c.rule_version AS ruleVersion, c.hidden,
    CASE WHEN c.parent_id IS NULL THEN 1 ELSE EXISTS (SELECT 1 FROM chapters p
      WHERE p.id = c.parent_id AND p.book_id = c.book_id AND p.level = 0 AND p.sort_order < c.sort_order
        AND json_extract(p.start_locator_json, '$.offset') <= json_extract(c.start_locator_json, '$.offset')
        AND json_extract(p.end_locator_json, '$.offset') >= json_extract(c.end_locator_json, '$.offset')) END AS parentValid
    FROM chapters c WHERE c.book_id = ? AND c.sort_order > ? AND (? = 1 OR c.hidden = 0)
    ORDER BY c.sort_order LIMIT ?`).all(book.bookId, afterOrder ?? -1, includeHidden ? 1 : 0, limit)
    .map((row) => storedChapter(row, book))
}
export { snapshot as readChapterSnapshot, readChapters as readStoredChapters }

/** Also used inside write transactions; it never starts a nested read transaction. */
export function readChapterVisibility(database: DatabaseSync, bookId: string): ChapterVisibilityContext {
  const book = snapshot(database, bookId)
  const items = book.analysis ? readChapters(database, book, null, true, MAX_TXT_CHAPTERS + 1) : []
  if (items.length !== (book.analysis?.chapterCount ?? 0) || items.some((item, index) =>
    item.order !== index || (index > 0 && item.start.offset <= items[index - 1].start.offset))) corrupt()
  return Object.freeze({ book, items: Object.freeze(items), hidden: hiddenState(database, bookId) })
}

function checkHiddenMutation(input: unknown, field: 'chapterId' | 'startOffset', assertCurrent?: AssertChapterVisibility): asserts input is HiddenMutation {
  if (!chapterRecord(input) || !chapterKeys(input, ['bookId', 'contentHash', 'expectedRevision', 'expectedGeneration', field]) ||
    !identifier(input.bookId) || !isChapterHash(input.contentHash) || !chapterInteger(input.expectedRevision, Number.MAX_SAFE_INTEGER) ||
    !nullableGeneration(input.expectedGeneration) || (field === 'chapterId' ? !identifier(input.chapterId)
      : !chapterInteger(input.startOffset, MAX_BOOK_BYTES * 2 - 1)) ||
    (assertCurrent !== undefined && (typeof assertCurrent !== 'function' || assertCurrent.constructor.name === 'AsyncFunction'))) invalid()
}

function checkVisibility(current: ChapterVisibilityContext, input: HiddenMutation, assertCurrent?: AssertChapterVisibility): void {
  const { book, hidden } = current
  if (assertCurrent && assertCurrent(current) !== undefined) invalid()
  if (book.format !== 'txt' || book.deletedAt !== null || book.contentHash !== input.contentHash ||
    hidden.revision !== input.expectedRevision || (book.analysis?.generation ?? null) !== input.expectedGeneration) conflict()
}

export class SqliteChaptersRepository {
  private readDatabase: DatabaseSync | undefined
  private readEpoch = 0
  constructor(private readonly connection: DatabaseConnection, private readonly now: () => string = () => new Date().toISOString()) {}

  /** Connection-local writes, other connections' commits, schema edits and reopen all invalidate readers. */
  getReadRevision(): string {
    return this.connection.run((db) => {
      if (this.readDatabase !== db) { this.readDatabase = db; this.readEpoch++ }
      const changes = db.prepare('SELECT total_changes() AS n').get()?.n
      const external = db.prepare('PRAGMA data_version').get()?.data_version
      const schema = db.prepare('PRAGMA schema_version').get()?.schema_version
      if (![changes, external, schema].every((value) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)) corrupt()
      return `${this.readEpoch}:${changes}:${external}:${schema}`
    })
  }

  /** Consistent synchronous read across bounded pages; never hold a transaction over await. */
  withReadSnapshot<T>(read: () => T): T {
    if (typeof read !== 'function' || read.constructor.name === 'AsyncFunction') invalid()
    return this.connection.run((db) => {
      if (db.isTransaction) invalid()
      db.exec('BEGIN')
      try {
        const result = read()
        if (result && typeof (result as { then?: unknown }).then === 'function') invalid()
        db.exec('COMMIT')
        return result
      } catch (error) {
        try { db.exec('ROLLBACK') } catch { /* Preserve the original failure. */ }
        throw error
      }
    })
  }

  getSnapshot(bookId: string): ChapterBookSnapshot {
    if (!identifier(bookId)) invalid()
    return this.connection.run((db) => snapshot(db, bookId))
  }

  /** A bounded, consistent read of the committed directory. No canonical text access. */
  getVisibleOutline(bookId: string): { readonly book: ChapterBookSnapshot; readonly items: readonly StoredTxtChapter[] } {
    if (!identifier(bookId)) invalid()
    return this.withReadSnapshot(() => this.connection.run((db) => {
      const book = snapshot(db, bookId)
      const items = book.state === 'ready' ? readChapters(db, book, null, false, MAX_TXT_CHAPTERS + 1) : []
      if (items.length > (book.analysis?.chapterCount ?? 0)) corrupt()
      let previousOrder = -1, previousStart = -1
      for (const item of items) {
        if (item.order <= previousOrder || item.start.offset <= previousStart) corrupt()
        previousOrder = item.order
        previousStart = item.start.offset
      }
      return Object.freeze({ book, items: Object.freeze(items) })
    }))
  }

  getPage(bookId: string, request: ChapterPageRequest): ChapterPage {
    if (!identifier(bookId) || !chapterRecord(request) || !chapterKeys(request, ['afterOrder', 'limit', 'includeHidden', 'expectedGeneration']) ||
      !(request.afterOrder === null || chapterInteger(request.afterOrder, MAX_TXT_CHAPTERS - 1)) ||
      !chapterInteger(request.limit, MAX_CHAPTER_PAGE_SIZE, 1) || typeof request.includeHidden !== 'boolean' ||
      !nullableGeneration(request.expectedGeneration)) invalid()
    return this.connection.run((db) => {
      const book = snapshot(db, bookId), analysis = book.analysis
      if ((analysis?.generation ?? null) !== request.expectedGeneration) conflict()
      if (!analysis || book.state === 'unsupported' || analysis.contentHash !== book.contentHash || analysis.contentLength !== book.contentLength) {
        return Object.freeze({ generation: analysis?.generation ?? null, items: Object.freeze([]), nextOrder: null })
      }
      const parsed = readChapters(db, book, request.afterOrder, request.includeHidden, request.limit + 1)
      const items = Object.freeze(parsed.slice(0, request.limit))
      return Object.freeze({ generation: analysis.generation, items, nextOrder: parsed.length > request.limit ? items.at(-1)!.order : null })
    })
  }

  /** Search-only committed chapter pagination that still reads chapters for soft-deleted books when includeDeleted is requested. */
  getSearchPage(bookId: string, request: ChapterPageRequest): ChapterPage {
    if (!identifier(bookId) || !chapterRecord(request) || !chapterKeys(request, ['afterOrder', 'limit', 'includeHidden', 'expectedGeneration']) ||
      !(request.afterOrder === null || chapterInteger(request.afterOrder, MAX_TXT_CHAPTERS - 1)) ||
      !chapterInteger(request.limit, MAX_CHAPTER_PAGE_SIZE, 1) || typeof request.includeHidden !== 'boolean' ||
      !nullableGeneration(request.expectedGeneration)) invalid()
    return this.connection.run((db) => {
      const book = snapshot(db, bookId), analysis = book.analysis
      if ((analysis?.generation ?? null) !== request.expectedGeneration) conflict()
      if (!analysis || book.format !== 'txt' || analysis.contentHash !== book.contentHash ||
        analysis.contentLength !== book.contentLength || analysis.ruleVersion !== TXT_CHAPTER_RULE_VERSION) {
        return Object.freeze({ generation: analysis?.generation ?? null, items: Object.freeze([]), nextOrder: null })
      }
      const parsed = readChapters(db, book, request.afterOrder, request.includeHidden, request.limit + 1)
      const items = Object.freeze(parsed.slice(0, request.limit))
      return Object.freeze({ generation: analysis.generation, items, nextOrder: parsed.length > request.limit ? items.at(-1)!.order : null })
    })
  }

  getHiddenSnapshot(bookId: string): HiddenChapterSnapshot {
    if (!identifier(bookId)) invalid()
    return this.withReadSnapshot(() => this.connection.run((db) => {
      const book = snapshot(db, bookId), state = hiddenState(db, bookId)
      const count = db.prepare('SELECT count(*) AS n FROM chapter_hidden_choices WHERE book_id = ? AND content_hash = ?')
        .get(bookId, book.contentHash)?.n
      if (!chapterInteger(count, state.totalChoices)) corrupt()
      return Object.freeze({ book, ...state, matchingChoices: count })
    }))
  }

  getHiddenPage(bookId: string, request: HiddenChapterPageRequest): HiddenChapterPage {
    if (!identifier(bookId) || !chapterRecord(request) || !chapterKeys(request,
      ['contentHash', 'afterOffset', 'limit', 'expectedRevision', 'expectedGeneration']) || !isChapterHash(request.contentHash) ||
      !(request.afterOffset === null || chapterInteger(request.afterOffset, MAX_BOOK_BYTES * 2 - 1)) ||
      !chapterInteger(request.limit, MAX_CHAPTER_PAGE_SIZE, 1) || !chapterInteger(request.expectedRevision, Number.MAX_SAFE_INTEGER) ||
      !nullableGeneration(request.expectedGeneration)) invalid()
    return this.withReadSnapshot(() => this.connection.run((db) => {
      const book = snapshot(db, bookId), state = hiddenState(db, bookId)
      if (book.contentHash !== request.contentHash || state.revision !== request.expectedRevision ||
        (book.analysis?.generation ?? null) !== request.expectedGeneration) conflict()
      const count = db.prepare('SELECT count(*) AS n FROM chapter_hidden_choices WHERE book_id = ? AND content_hash = ?')
        .get(bookId, request.contentHash)?.n
      if (!chapterInteger(count, state.totalChoices)) corrupt()
      const rows = db.prepare(`${HIDDEN_CHOICE_SELECT} WHERE book_id = ? AND content_hash = ? AND start_offset > ?
        ORDER BY start_offset LIMIT ?`).all(bookId, request.contentHash, request.afterOffset ?? -1, request.limit + 1).map(hiddenChoice)
      if (rows.some((row) => row.contentLength !== book.contentLength)) corrupt()
      const recognized = new Set(book.state === 'ready' ? readChapters(db, book, null, true, MAX_TXT_CHAPTERS + 1).map((chapter) => chapter.start.offset) : [])
      const items = Object.freeze(rows.slice(0, request.limit).map((choice) => Object.freeze({ ...choice, recognized: recognized.has(choice.start.offset) })))
      return Object.freeze({ book, ...state, matchingChoices: count, items,
        nextOffset: rows.length > request.limit ? items.at(-1)!.start.offset : null })
    }))
  }

  hideChapter(input: HideChapterInput, assertCurrent?: AssertChapterVisibility): ChapterHiddenState {
    checkHiddenMutation(input, 'chapterId', assertCurrent)
    const createdAt = this.now()
    if (!timestamp(createdAt)) throw new StorageError('FAILED')
    return this.connection.transaction((db) => {
      const current = readChapterVisibility(db, input.bookId)
      checkVisibility(current, input, assertCurrent)
      if (current.book.state !== 'ready') conflict()
      const chapter = current.items.find((item) => item.id === input.chapterId)
      if (!chapter) conflict()
      const existing = db.prepare(`${HIDDEN_CHOICE_SELECT} WHERE book_id = ? AND content_hash = ? AND start_offset = ?`)
        .get(input.bookId, input.contentHash, chapter.start.offset)
      if (existing) {
        const choice = hiddenChoice(existing)
        if (choice.contentLength !== current.book.contentLength) corrupt()
      }
      else {
        if (current.hidden.totalChoices >= MAX_HIDDEN_CHAPTER_CHOICES) throw new AppError('STORAGE_FAILED', '隐藏记录已达每书十万项上限，请先恢复不需要的记录。')
        db.prepare(`INSERT INTO chapter_hidden_choices
          (book_id, locator_format, content_hash, content_length, start_offset, title, created_at) VALUES (?, 'txt', ?, ?, ?, ?, ?)`)
          .run(input.bookId, input.contentHash, current.book.contentLength, chapter.start.offset, chapter.title, createdAt)
      }
      if (db.prepare('UPDATE chapters SET hidden = 1 WHERE book_id = ? AND id = ?').run(input.bookId, chapter.id).changes !== 1) conflict()
      return hiddenState(db, input.bookId)
    })
  }

  restoreHiddenChapter(input: RestoreHiddenChapterInput, assertCurrent?: AssertChapterVisibility): ChapterHiddenState {
    checkHiddenMutation(input, 'startOffset', assertCurrent)
    return this.connection.transaction((db) => {
      const current = readChapterVisibility(db, input.bookId)
      checkVisibility(current, input, assertCurrent)
      const existing = db.prepare(`${HIDDEN_CHOICE_SELECT} WHERE book_id = ? AND content_hash = ? AND start_offset = ?`)
        .get(input.bookId, input.contentHash, input.startOffset)
      if (existing) {
        const choice = hiddenChoice(existing)
        if (choice.contentLength !== current.book.contentLength) corrupt()
        db.prepare('DELETE FROM chapter_hidden_choices WHERE book_id = ? AND content_hash = ? AND start_offset = ?')
          .run(input.bookId, input.contentHash, input.startOffset)
      }
      // The independent choice is authoritative, including an idempotent restore
      // after a projection-only edit. Never report success while leaving it hidden.
      db.prepare('UPDATE chapters SET hidden = 0 WHERE book_id = ? AND id = ?')
        .run(input.bookId, createTxtChapterId(input.bookId, input.contentHash, input.startOffset))
      return hiddenState(db, input.bookId)
    })
  }

  /** Synchronous Main transaction: no await, worker work, body reads, or partial publication. */
  replace(input: ReplaceTxtChaptersInput, assertSourceCurrent?: () => void): ChapterAnalysisState {
    return this.connection.transaction(this.prepareReplacement(input, assertSourceCurrent))
  }

  prepareReplacement(input: ReplaceTxtChaptersInput, assertSourceCurrent?: () => void): (db: DatabaseSync) => ChapterAnalysisState {
    if (!chapterRecord(input) || !chapterKeys(input, ['bookId', 'contentHash', 'expectedGeneration', 'generation', 'outline']) ||
      !identifier(input.bookId) || !isChapterHash(input.contentHash) || !nullableGeneration(input.expectedGeneration) ||
      !isChapterGeneration(input.generation) || input.generation === input.expectedGeneration ||
      (assertSourceCurrent !== undefined && typeof assertSourceCurrent !== 'function')) invalid()
    const { bookId, contentHash, expectedGeneration, generation } = input
    const outline = parseTxtChapterOutline(input.outline), updatedAt = this.now()
    if (!timestamp(updatedAt)) throw new StorageError('FAILED')
    // A synchronous capability probe may be supplied by the Main processor. Reject an
    // accidentally async probe: its result could arrive after the transaction commits.
    const assertSource = () => { if (assertSourceCurrent && assertSourceCurrent() !== undefined) invalid() }
    return (db) => {
      if (!db.isTransaction) invalid()
      const book = snapshot(db, bookId)
      if (book.format !== 'txt' || book.deletedAt !== null || book.contentHash !== contentHash || book.contentLength !== outline.contentLength ||
        (book.analysis?.generation ?? null) !== expectedGeneration || (book.analysis && book.analysis.ruleVersion > outline.ruleVersion)) conflict()
      // BEGIN IMMEDIATE may have waited on another writer. Probe after acquiring the lock.
      assertSource()
      hiddenState(db, bookId)
      if (db.prepare(`SELECT 1 FROM chapter_hidden_choices WHERE book_id = ? AND content_hash = ?
        AND content_length != ? LIMIT 1`).get(bookId, contentHash, outline.contentLength)) corrupt()
      const previous = db.prepare('SELECT sort_order AS "order" FROM chapters WHERE book_id = ? LIMIT ?').all(bookId, MAX_TXT_CHAPTERS + 1)
      if (previous.length > MAX_TXT_CHAPTERS || previous.some((row) => !chapterInteger(row.order, MAX_TXT_CHAPTERS - 1)) ||
        (book.analysis && previous.length !== book.analysis.chapterCount)) corrupt()
      // Move old positions aside, then upsert stable identities. Deleting first would
      // irreversibly SET NULL existing annotation references even if the ID is reinserted.
      db.prepare('UPDATE chapters SET sort_order = sort_order + ? WHERE book_id = ?').run(MAX_TXT_CHAPTERS, bookId)
      const ids = outline.chapters.map((entry) => createTxtChapterId(bookId, contentHash, entry.start.offset))
      const upsert = db.prepare(`INSERT INTO chapters (id, book_id, parent_id, title, level, sort_order,
        locator_schema_version, locator_format, start_locator_json, end_locator_json, rule_version, hidden)
        VALUES (?, ?, ?, ?, ?, ?, 1, 'txt', ?, ?, ?, EXISTS (SELECT 1 FROM chapter_hidden_choices
          WHERE book_id = ? AND content_hash = ? AND start_offset = ?))
        ON CONFLICT(id) DO UPDATE SET parent_id = excluded.parent_id, title = excluded.title, level = excluded.level,
          sort_order = excluded.sort_order, locator_schema_version = excluded.locator_schema_version,
          locator_format = excluded.locator_format, start_locator_json = excluded.start_locator_json,
          end_locator_json = excluded.end_locator_json, rule_version = excluded.rule_version, hidden = excluded.hidden
        WHERE chapters.book_id = excluded.book_id`)
      for (const entry of outline.chapters) {
        if (upsert.run(ids[entry.order], bookId, entry.parentOrder === null ? null : ids[entry.parentOrder], entry.title,
          entry.level, entry.order, JSON.stringify(entry.start), JSON.stringify(entry.end), outline.ruleVersion,
          bookId, contentHash, entry.start.offset).changes !== 1) conflict()
      }
      // Removed headings lose only the obsolete relation, never the annotation or its display title.
      db.prepare(`UPDATE annotations SET chapter_title = coalesce(chapter_title, (SELECT title FROM chapters WHERE id = annotations.chapter_id))
        WHERE book_id = ? AND chapter_id IN (SELECT id FROM chapters WHERE book_id = ? AND sort_order >= ?)`)
        .run(bookId, bookId, MAX_TXT_CHAPTERS)
      db.prepare('DELETE FROM chapters WHERE book_id = ? AND sort_order >= ?').run(bookId, MAX_TXT_CHAPTERS)
      db.prepare(`INSERT INTO chapter_analyses VALUES (?, 'txt', ?, ?, ?, ?, ?, ?)
        ON CONFLICT(book_id) DO UPDATE SET locator_format = excluded.locator_format, content_hash = excluded.content_hash,
          content_length = excluded.content_length, rule_version = excluded.rule_version, generation = excluded.generation,
          chapter_count = excluded.chapter_count, updated_at = excluded.updated_at`)
        .run(bookId, contentHash, outline.contentLength, outline.ruleVersion, generation, outline.chapters.length, updatedAt)
      // External files are not locked by SQLite. A change during row writes rolls everything back.
      assertSource()
      return Object.freeze({ contentHash, contentLength: outline.contentLength, ruleVersion: outline.ruleVersion,
        generation, chapterCount: outline.chapters.length, updatedAt })
    }
  }
}
