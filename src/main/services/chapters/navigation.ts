import { createHash } from 'node:crypto'
import { type ChapterFacts, type ChapterItem, type ChapterLocateRequest, type ChapterLocation,
  type ChapterPage, type ChapterPageRequest, type ChapterStatus, type ChapterStatusRequest,
  type ChapterHideRequest, type ChapterHiddenPageRequest, type ChapterHiddenPage, type ChapterHiddenStatus,
  type ChapterRestoreRequest, type ChapterMutation } from '../../../shared/chapters/contracts'
import { chapterCursor, readChapterCursor, hiddenCursor, readHiddenCursor } from '../../../shared/chapters/validation'
import type { SqliteChaptersRepository, ChapterVisibilityContext, ChapterBookSnapshot, StoredTxtChapter } from '../../db/chapters-repository'
import { ChapterFactsConflict } from '../../db/chapters-repository'
import { AppError } from '../errors'
import type { LibraryRepositoryContract } from '../repository-contracts'
import type { TaskCoordinator } from '../tasks/coordinator'

type DirectoryRepository = Pick<SqliteChaptersRepository, 'getReadRevision' | 'getVisibleOutline' | 'getHiddenSnapshot' | 'getHiddenPage' | 'hideChapter' | 'restoreHiddenChapter'>
type AnalysisTasks = Pick<TaskCoordinator, 'getLatestAnalysisTask'>
interface DirectorySnapshot { readonly facts: ChapterFacts; readonly items: readonly ChapterItem[] }
const MAX_RETAINED_DIRECTORIES = 4

export class ChapterNavigationError extends Error {
  constructor(readonly code: 'CONFLICT' | 'UNSUPPORTED_FORMAT') { super(code) }
}

function conflict(): never { throw new ChapterNavigationError('CONFLICT') }
function missing(): never { throw new AppError('BOOK_NOT_FOUND', '这本书已不在书架中。') }

/** Preserve explicit service conflicts while SQLite still sanitizes unknown guard errors. */
function visibilityWrite(write: (guard: (current: ChapterVisibilityContext) => void) => unknown,
  assertCurrent: (current: ChapterVisibilityContext) => void): void {
  let guardConflict: ChapterNavigationError | undefined
  try {
    write((current) => {
      try { assertCurrent(current) }
      catch (error) {
        if (error instanceof ChapterNavigationError) guardConflict = error
        throw error
      }
    })
  } catch (error) {
    if (guardConflict) throw guardConflict
    if (error instanceof ChapterFactsConflict) conflict()
    throw error
  }
}

function hiddenRead<T>(read: () => T): T {
  try { return read() }
  catch (error) { if (error instanceof ChapterFactsConflict) conflict(); throw error }
}

function capture(repository: DirectoryRepository, bookId: string): DirectorySnapshot {
  return project(bookId, repository.getVisibleOutline(bookId))
}

function project(bookId: string, { book, items }: { book: ChapterBookSnapshot; items: readonly StoredTxtChapter[] }): DirectorySnapshot {
  if (book.deletedAt !== null) missing()
  if (book.state === 'unsupported') return { facts: { state: 'unsupported', reason: 'format' }, items: [] }
  const { contentHash, contentLength } = book
  if (book.state !== 'ready') return { facts: { state: book.state, contentHash, contentLength }, items: [] }
  const { generation, ruleVersion } = book.analysis!
  const chapters = items.map(({ id, parentId, title, level, order, start, end }) =>
    Object.freeze({ id, parentId, title, level, order, start, end }))
  const revision = createHash('sha256')
    .update(JSON.stringify([bookId, contentHash, contentLength, ruleVersion, generation, chapters])).digest('hex')
  return { facts: { state: 'ready', contentHash, contentLength, revision, visibleCount: chapters.length }, items: chapters }
}

export class ChapterNavigation {
  private readonly directories = new Map<string, DirectorySnapshot>()
  private storageRevision: string | undefined

  constructor(private readonly library: Pick<LibraryRepositoryContract, 'getSearchSnapshot'>,
    private readonly tasks: AnalysisTasks, private readonly repository?: DirectoryRepository,
    private readonly onCommitted: (bookId: string) => void = () => undefined) {}

  private read(bookId: string, repository: DirectoryRepository): DirectorySnapshot {
    const before = repository.getReadRevision()
    if (this.storageRevision !== before) {
      this.directories.clear()
      this.storageRevision = before
    }
    const cached = this.directories.get(bookId)
    const result = cached ?? capture(repository, bookId)
    const after = repository.getReadRevision()
    if (before !== after) {
      this.directories.clear()
      this.storageRevision = after
      conflict()
    }
    this.directories.delete(bookId)
    this.directories.set(bookId, result)
    if (this.directories.size > MAX_RETAINED_DIRECTORIES) this.directories.delete(this.directories.keys().next().value!)
    return result
  }

  private async checkLegacyBook(bookId: string): Promise<void> {
    const { book } = await this.library.getSearchSnapshot(bookId)
    if (book.deletedAt !== null) missing()
  }

  async status({ bookId }: ChapterStatusRequest): Promise<ChapterStatus> {
    if (!this.repository) {
      await this.checkLegacyBook(bookId)
      return { schemaVersion: 1, bookId, facts: { state: 'unsupported', reason: 'legacy' }, task: null }
    }
    const { facts } = this.read(bookId, this.repository)
    const task = facts.state === 'unsupported' ? null : this.tasks.getLatestAnalysisTask(bookId, facts.contentHash)
    return { schemaVersion: 1, bookId, facts: { ...facts }, task }
  }

  private async available(bookId: string): Promise<DirectoryRepository> {
    if (this.repository) return this.repository
    await this.checkLegacyBook(bookId)
    throw new ChapterNavigationError('UNSUPPORTED_FORMAT')
  }

  private ready(bookId: string, revision: string, repository: DirectoryRepository) {
    const { facts, items } = this.read(bookId, repository)
    if (facts.state === 'unsupported') throw new ChapterNavigationError('UNSUPPORTED_FORMAT')
    if (facts.state !== 'ready' || facts.revision !== revision) conflict()
    return { facts, items }
  }

  async page({ bookId, revision, cursor, pageSize }: ChapterPageRequest): Promise<ChapterPage> {
    const repository = await this.available(bookId)
    // Keep validation and projection in one synchronous turn of the SQLite facts.
    const { items } = this.ready(bookId, revision, repository)
    let first = 0
    if (cursor !== null) {
      const parsed = readChapterCursor(cursor)
      if (!parsed || parsed.revision !== revision) conflict()
      const previous = items.findIndex((item) => item.order === parsed.order)
      if (previous < 0 || previous === items.length - 1) conflict()
      first = previous + 1
    }
    const page = items.slice(first, first + pageSize)
    const nextCursor = first + page.length < items.length ? chapterCursor(revision, page.at(-1)!.order) : null
    return { schemaVersion: 1, bookId, revision, items: page, nextCursor }
  }


  private hiddenRevision(book: ChapterBookSnapshot, revision: number): string {
    return createHash('sha256').update(JSON.stringify([book.bookId, book.contentHash, book.contentLength,
      revision, book.state, book.analysis])).digest('hex')
  }

  private hiddenBook(book: ChapterBookSnapshot): void {
    if (book.deletedAt !== null) missing()
    if (book.format !== 'txt') throw new ChapterNavigationError('UNSUPPORTED_FORMAT')
  }

  async hiddenStatus({ bookId }: ChapterStatusRequest): Promise<ChapterHiddenStatus> {
    const repository = await this.available(bookId)
    const snapshot = repository.getHiddenSnapshot(bookId)
    this.hiddenBook(snapshot.book)
    return { schemaVersion: 1 as const, bookId, contentHash: snapshot.book.contentHash,
      contentLength: snapshot.book.contentLength, revision: this.hiddenRevision(snapshot.book, snapshot.revision), count: snapshot.matchingChoices }
  }

  async hiddenPage({ bookId, revision, cursor, pageSize }: ChapterHiddenPageRequest): Promise<ChapterHiddenPage> {
    const repository = await this.available(bookId)
    const snapshot = repository.getHiddenSnapshot(bookId)
    this.hiddenBook(snapshot.book)
    if (this.hiddenRevision(snapshot.book, snapshot.revision) !== revision) conflict()
    const parsed = cursor === null ? null : readHiddenCursor(cursor)
    if (cursor !== null && (!parsed || parsed.revision !== revision)) conflict()
    const request = { contentHash: snapshot.book.contentHash, expectedRevision: snapshot.revision,
      expectedGeneration: snapshot.book.analysis?.generation ?? null }
    if (parsed) {
      const previous = hiddenRead(() => repository.getHiddenPage(bookId, { ...request, afterOffset: parsed.offset === 0 ? null : parsed.offset - 1, limit: 1 }))
      if (previous.items[0]?.start.offset !== parsed.offset) conflict()
    }
    const page = hiddenRead(() => repository.getHiddenPage(bookId, { ...request, afterOffset: parsed?.offset ?? null, limit: pageSize }))
    this.hiddenBook(page.book)
    if (this.hiddenRevision(page.book, page.revision) !== revision) conflict()
    if (parsed && page.items.length === 0) conflict()
    const items = page.items.map((choice) => ({ startOffset: choice.start.offset, title: choice.title, recognized: choice.recognized }))
    return { schemaVersion: 1 as const, bookId, revision, items,
      nextCursor: page.nextOffset === null ? null : hiddenCursor(revision, page.nextOffset) }
  }

  async hide(request: ChapterHideRequest, assertActive: () => void = () => undefined): Promise<ChapterMutation> {
    const repository = await this.available(request.bookId)
    assertActive()
    const snapshot = repository.getHiddenSnapshot(request.bookId)
    this.hiddenBook(snapshot.book)
    if (this.hiddenRevision(snapshot.book, snapshot.revision) !== request.hiddenRevision) conflict()
    visibilityWrite((guard) => repository.hideChapter({ bookId: request.bookId, contentHash: request.contentHash, chapterId: request.chapterId,
      expectedRevision: snapshot.revision, expectedGeneration: snapshot.book.analysis?.generation ?? null }, guard), (current) => {
      assertActive()
      this.hiddenBook(current.book)
      if (this.hiddenRevision(current.book, current.hidden.revision) !== request.hiddenRevision) conflict()
      const projected = project(request.bookId, { book: current.book, items: current.items.filter((item) => !item.hidden) })
      if (projected.facts.state !== 'ready' || projected.facts.contentHash !== request.contentHash ||
        projected.facts.revision !== request.revision || !projected.items.some((item) => item.id === request.chapterId)) conflict()
    })
    try { this.onCommitted(request.bookId) } catch { /* Committed writes remain successful; startup repairs the index. */ }
    return { schemaVersion: 1 as const, bookId: request.bookId, accepted: true as const }
  }

  async restore(request: ChapterRestoreRequest, assertActive: () => void = () => undefined): Promise<ChapterMutation> {
    const repository = await this.available(request.bookId)
    assertActive()
    const snapshot = repository.getHiddenSnapshot(request.bookId)
    this.hiddenBook(snapshot.book)
    if (this.hiddenRevision(snapshot.book, snapshot.revision) !== request.revision) conflict()
    if (request.startOffset >= snapshot.book.contentLength) throw new AppError('INVALID_REQUEST', '定位超出当前正文范围。')
    const page = hiddenRead(() => repository.getHiddenPage(request.bookId, { contentHash: snapshot.book.contentHash,
      expectedRevision: snapshot.revision, expectedGeneration: snapshot.book.analysis?.generation ?? null,
      afterOffset: request.startOffset === 0 ? null : request.startOffset - 1, limit: 1 }))
    if (page.items[0]?.start.offset !== request.startOffset) conflict()
    visibilityWrite((guard) => repository.restoreHiddenChapter({ bookId: request.bookId, contentHash: snapshot.book.contentHash, startOffset: request.startOffset,
      expectedRevision: snapshot.revision, expectedGeneration: snapshot.book.analysis?.generation ?? null }, guard), (current) => {
      assertActive()
      this.hiddenBook(current.book)
      if (request.startOffset >= current.book.contentLength || this.hiddenRevision(current.book, current.hidden.revision) !== request.revision) conflict()
    })
    try { this.onCommitted(request.bookId) } catch { /* Committed writes remain successful; startup repairs the index. */ }
    return { schemaVersion: 1 as const, bookId: request.bookId, accepted: true as const }
  }

  async locate({ bookId, revision, contentHash, locator }: ChapterLocateRequest): Promise<ChapterLocation> {
    const repository = await this.available(bookId)
    const { facts, items } = this.ready(bookId, revision, repository)
    if (contentHash !== facts.contentHash) conflict()
    if (locator.offset > facts.contentLength) throw new AppError('INVALID_REQUEST', '定位超出当前正文范围。')
    // Ranges are half-open. An EOF anchor refers to the last character, if any.
    const offset = Math.min(locator.offset, facts.contentLength - 1)
    let chapter: ChapterItem | null = null
    for (let index = items.length - 1; index >= 0; index--) {
      const candidate = items[index]
      if (candidate.start.offset > offset || candidate.end.offset <= offset) continue
      if (candidate.level === 1) { chapter = candidate; break }
      chapter ??= candidate
    }
    return { schemaVersion: 1, bookId, revision, chapter }
  }
}
