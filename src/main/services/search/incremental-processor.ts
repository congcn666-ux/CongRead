import { MAX_BOOK_BYTES, MAX_CANONICAL_TEXT_UNITS } from '../../../shared/models'
import { isSearchHash, isSearchIdentifier, isSearchLocator, isSearchText } from '../../../shared/search'
import { AppError } from '../errors'
import type { LibraryRepositoryContract } from '../repository-contracts'
import { IMPORT_DIRECTORY_ID } from '../import/workspace'
import type { TaskExecutionContext } from '../tasks/coordinator'
import { SearchCacheFiles } from './cache-files'
import { parseSearchFieldUpdate, type SearchFieldUpdate } from './contracts'
import { runIndexWorker } from './worker-client'
import { indexExpectedFacts, type IndexWorkerInput } from './worker-protocol'
import type { ChapterSearchSources } from './chapter-sources'

export interface IncrementalFactStamp {
  readonly bookId: string
  readonly contentHash: string
  readonly contentLength: number
  readonly format: 'txt'
  /** Stable revision of all relevant committed facts, not an index-derived value. */
  readonly revision: string
  readonly title?: string
  readonly bookRevision?: string
  readonly chapterRevision?: string
}
export interface IncrementalIndexSource {
  capture(update: SearchFieldUpdate, signal: AbortSignal): Promise<{
    readonly facts: IncrementalFactStamp
    readonly documents: IndexWorkerInput['documents']
    readonly chapters?: ChapterSearchSources
  }>
  /** Must synchronously re-read/validate committed fact revision at the publication gate. */
  isCurrent(facts: IncrementalFactStamp): boolean
}
function invalid(): never { throw new AppError('INVALID_REQUEST', '搜索增量请求无效。') }
function cancelled(): never { throw new AppError('CANCELLED', '索引任务已取消或书籍事实已变化。') }

/** Replace only requested fields backed by committed SQLite sources, including explicitly empty lists. */
export function withSqliteChapterIncrementalSources(source: IncrementalIndexSource,
  library: Pick<LibraryRepositoryContract, 'getIndexFactSnapshot'>,
  chapters: (bookId: string) => ChapterSearchSources): IncrementalIndexSource {
  return {
    async capture(update, signal) {
      const book = library.getIndexFactSnapshot(update.bookId)
      const captured = await source.capture(update, signal)
      const chapter = chapters(update.bookId)
      if (signal.aborted || book.revision !== library.getIndexFactSnapshot(update.bookId).revision ||
        captured.facts.bookId !== book.id || captured.facts.contentHash !== book.contentHash ||
        captured.facts.contentLength !== book.contentLength || chapter.contentHash !== book.contentHash ||
        chapter.contentLength !== book.contentLength) cancelled()
      const outline = update.fields.includes('chapter') ? chapter.documents : undefined
      const author = update.fields.includes('author') ? chapter.author : undefined
      const tags = update.fields.includes('tag') ? chapter.tags : undefined
      const bookmarks = update.fields.includes('bookmark') ? chapter.bookmarks : undefined
      const marks = update.fields.includes('note') ? chapter.marks : undefined
      const documents = captured.documents.filter(({ field }) =>
        !(field === 'chapter' && outline) && !(field === 'author' && author) &&
        !(field === 'bookmark' && bookmarks) && !(field === 'note' && marks) && !(field === 'tag' && tags))
      if (outline) documents.push(...outline)
      if (author) documents.push(...author)
      if (bookmarks) documents.push(...bookmarks)
      if (marks) documents.push(...marks)
      if (tags) documents.push(...tags)
      return { facts: { ...captured.facts, title: book.title, bookRevision: book.revision, chapterRevision: chapter.revision },
        documents, chapters: chapter }
    },
    isCurrent(stamp) {
      if (source.isCurrent(stamp) !== true) return false
      try {
        const book = library.getIndexFactSnapshot(stamp.bookId)
        const chapter = chapters(stamp.bookId)
        return book.revision === stamp.bookRevision && book.title === stamp.title &&
          chapter.revision === stamp.chapterRevision && chapter.contentHash === stamp.contentHash &&
          chapter.contentLength === stamp.contentLength
      } catch { return false }
    },
  }
}

/** Maintenance source for committed titles, chapters, annotations and tags. */
export function createMetadataIncrementalIndexSource(
  library: Pick<LibraryRepositoryContract, 'getIndexFactSnapshot'>,
  chapters: (bookId: string) => ChapterSearchSources): IncrementalIndexSource {
  const source: IncrementalIndexSource = {
    async capture(update) {
      const book = library.getIndexFactSnapshot(update.bookId)
      if (book.format !== 'txt') throw new AppError('UNSUPPORTED_FILE', '此格式暂不支持章节索引。')
      return { facts: { bookId: book.id, contentHash: book.contentHash, contentLength: book.contentLength,
        format: 'txt', revision: book.revision },
        documents: update.fields.includes('title') ? [{ field: 'title', source: {
          id: `${book.id}:title`, bookId: book.id, text: book.title,
          locator: { schemaVersion: 1, format: 'txt', offset: 0 },
        } }] : [] }
    },
    isCurrent(stamp) {
      try { return library.getIndexFactSnapshot(stamp.bookId).revision === stamp.revision } catch { return false }
    },
  }
  return withSqliteChapterIncrementalSources(source, library, chapters)
}

/** Main-only interface for post-commit feature mutations; never accepts Renderer cache writes. */
export function createIncrementalIndexProcessor(userData: string, workerFile: string, source: IncrementalIndexSource,
  options: { readonly runWorker?: typeof runIndexWorker; readonly retainPrevious?: boolean } = {}) {
  const runWorker = options.runWorker ?? runIndexWorker
  return async (input: SearchFieldUpdate, context: TaskExecutionContext): Promise<void> => {
    const update = parseSearchFieldUpdate(input)
    if (!IMPORT_DIRECTORY_ID.test(update.bookId)) invalid()
    if (context.signal.aborted) cancelled()
    const captured = await source.capture(update, context.signal), facts = captured.facts
    if (!facts || facts.bookId !== update.bookId || facts.contentHash !== update.contentHash || facts.format !== 'txt' ||
      !Number.isSafeInteger(facts.contentLength) || facts.contentLength < 0 || facts.contentLength > MAX_CANONICAL_TEXT_UNITS || !isSearchHash(facts.revision)) invalid()
    const chapters = captured.chapters
    if (chapters && (!isSearchHash(facts.chapterRevision) || !isSearchHash(facts.bookRevision) ||
      typeof facts.title !== 'string' || !facts.title.trim() || facts.title.length > 1000 || !isSearchText(facts.title) ||
      chapters.bookId !== facts.bookId || chapters.contentHash !== facts.contentHash ||
      chapters.contentLength !== facts.contentLength || chapters.revision !== facts.chapterRevision ||
      !Array.isArray(chapters.documents) || (chapters.author !== undefined && !Array.isArray(chapters.author)) ||
      (chapters.bookmarks !== undefined && !Array.isArray(chapters.bookmarks)) ||
      (chapters.tags !== undefined && !Array.isArray(chapters.tags)) || (chapters.marks !== undefined && !Array.isArray(chapters.marks)))) invalid()
    const stamp: IncrementalFactStamp = Object.freeze({ bookId: facts.bookId, contentHash: facts.contentHash,
      contentLength: facts.contentLength, format: 'txt', revision: facts.revision,
      ...(chapters ? { title: facts.title, bookRevision: facts.bookRevision, chapterRevision: facts.chapterRevision } : {}) })
    if (!Array.isArray(captured.documents) || captured.documents.length > 65_536) invalid()
    let units = 0, encoded = 0, bodies = 0
    const unique = new Set<string>()
    const documents = Object.freeze(captured.documents.map(({ field, source: logical }) => {
      if (!update.fields.includes(field) || !logical || logical.bookId !== stamp.bookId || !isSearchIdentifier(logical.id) ||
        !isSearchLocator(logical.locator) || logical.locator.format !== 'txt' || logical.locator.offset > stamp.contentLength ||
        typeof logical.text !== 'string' || logical.text.length > MAX_CANONICAL_TEXT_UNITS || !isSearchText(logical.text)) invalid()
      const key = `${field}:${logical.id}`
      if (unique.has(key)) invalid()
      unique.add(key)
      if (field === 'body' && (++bodies !== 1 || logical.locator.offset !== 0 || logical.text.length !== stamp.contentLength)) invalid()
      units += logical.text.length
      const document = Object.freeze({ field, source: Object.freeze({ id: logical.id, bookId: logical.bookId, text: logical.text,
        locator: Object.freeze({ ...logical.locator, ...(logical.locator.quote ? { quote: Object.freeze({ ...logical.locator.quote }) } : {}) }) }) })
      encoded += Buffer.byteLength(JSON.stringify(document), 'utf8')
      if (units > 4 * MAX_BOOK_BYTES || encoded > 128 * 1024 * 1024) invalid()
      return document
    }))
    if (bodies !== (update.fields.includes('body') ? 1 : 0)) invalid()
    for (const field of ['chapter', 'note', 'tag'] as const) {
      const expected = field === 'chapter' ? chapters?.documents : field === 'tag' ? chapters?.tags : chapters?.marks
      if (!expected || !update.fields.includes(field)) continue
      const actual = documents.filter((document) => document.field === field)
      if (actual.length !== expected.length || actual.some(({ source }, index) => {
        const target = expected[index]!.source
        return source.id !== target.id || source.text !== target.text || source.locator.offset !== target.locator.offset
      })) invalid()
    }
    const current = () => {
      if (context.signal.aborted || source.isCurrent(stamp) !== true) cancelled()
    }
    current()
    const cache = await SearchCacheFiles.open(userData), previous = await cache.inspectPublished(update.bookId)
    if (!previous) throw new AppError('STORAGE_FAILED', '书籍尚无可增量更新的索引，请先重建。')
    const workspace = await cache.create(update.bookId, update.contentHash)
    try {
      await workspace.seedFrom(previous, context.signal)
      current()
      const reserved = await workspace.assertOwned()
      await runWorker(workerFile, { schemaVersion: 1, filename: workspace.filename, dev: String(reserved.dev), ino: String(reserved.ino),
        bookId: update.bookId, contentHash: update.contentHash,
        ...(chapters ? { chapterRevision: chapters.revision } : {}), documents, update }, context.signal,
      (completedUnits, totalUnits) => {
        if (!context.reportProgress({ completedUnits, totalUnits })) cancelled()
      })
      current()
      if (chapters) {
        await runWorker(workerFile, { schemaVersion: 1, mode: 'integrity', filename: workspace.filename,
          dev: String(reserved.dev), ino: String(reserved.ino), bookId: update.bookId,
          contentHash: update.contentHash, documents: [],
          expectedFacts: indexExpectedFacts(stamp.title!, stamp.contentLength, chapters) }, context.signal, () => undefined)
        current()
      }
      const gate = () => { current(); if (!context.enterCommit()) return false; current(); return true }
      if (options.retainPrevious) await workspace.publishRepair(gate, previous, context.signal)
      else await workspace.publish(gate, previous, context.signal)
      current()
      if (!context.enterFinalize()) throw new AppError('STORAGE_FAILED', '索引任务未完成。')
      current()
    } finally { await workspace.cleanup() }
  }
}
