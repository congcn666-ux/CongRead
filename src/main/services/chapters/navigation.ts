import { createHash } from 'node:crypto'
import { type ChapterFacts, type ChapterItem, type ChapterLocateRequest, type ChapterLocation,
  type ChapterPage, type ChapterPageRequest, type ChapterStatus, type ChapterStatusRequest } from '../../../shared/chapters/contracts'
import { chapterCursor, readChapterCursor } from '../../../shared/chapters/validation'
import type { SqliteChaptersRepository } from '../../db/chapters-repository'
import { AppError } from '../errors'
import type { LibraryRepositoryContract } from '../repository-contracts'
import type { TaskCoordinator } from '../tasks/coordinator'

type DirectoryRepository = Pick<SqliteChaptersRepository, 'getReadRevision' | 'getVisibleOutline'>
type AnalysisTasks = Pick<TaskCoordinator, 'getLatestAnalysisTask'>
interface DirectorySnapshot { readonly facts: ChapterFacts; readonly items: readonly ChapterItem[] }
const MAX_RETAINED_DIRECTORIES = 4

export class ChapterNavigationError extends Error {
  constructor(readonly code: 'CONFLICT' | 'UNSUPPORTED_FORMAT') { super(code) }
}

function conflict(): never { throw new ChapterNavigationError('CONFLICT') }
function missing(): never { throw new AppError('BOOK_NOT_FOUND', '这本书已不在书架中。') }

function capture(repository: DirectoryRepository, bookId: string): DirectorySnapshot {
  const { book, items } = repository.getVisibleOutline(bookId)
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
    private readonly tasks: AnalysisTasks, private readonly repository?: DirectoryRepository) {}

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
