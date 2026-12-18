import { createHash } from 'node:crypto'
import type { Tag } from '../../../shared/domain'
import { createTxtLocator } from '../../../shared/locator'
import { MAX_BOOK_BYTES } from '../../../shared/models'
import { isSearchIdentifier, type SearchField } from '../../../shared/search'
import type { SearchDocument as LogicalDocument } from '../../formats/contracts'
import { createTxtChapterId, MAX_CHAPTER_PAGE_SIZE, type SqliteChaptersRepository } from '../../db/chapters-repository'
import { AppError } from '../errors'
import { chapterInteger, isChapterGeneration, isChapterHash, isChapterLocator, isChapterTitle } from '../chapters/outline-validation'
import { MAX_TXT_CHAPTERS, type TxtChapterOutline } from '../chapters/outline'
import { TXT_CHAPTER_RULE_VERSION } from '../chapters/scoring'
import type { IndexWorkerInput } from './worker-protocol'
import { withAnnotationSources, withBookmarkSources, type SearchBookmark, type SearchMark } from './annotation-sources'

type ChapterRepository = Pick<SqliteChaptersRepository, 'getSnapshot' | 'getPage'> &
  Partial<Pick<SqliteChaptersRepository, 'withReadSnapshot' | 'getSearchPage'>>
type ChapterDocument = { readonly field: SearchField; readonly source: LogicalDocument<'txt'> }
export interface ChapterSearchSources {
  readonly bookId: string
  readonly contentHash: string
  readonly contentLength: number
  readonly state: 'pending' | 'ready'
  /** Null is never the same as a committed zero-chapter analysis generation. */
  readonly generation: string | null
  /** Includes the actual visible source IDs, titles and offsets, not just row count. */
  readonly revision: string
  readonly documents: readonly ChapterDocument[]
  readonly author?: readonly ChapterDocument[]
  readonly tags?: readonly ChapterDocument[]
  readonly bookmarks?: readonly ChapterDocument[]
  readonly marks?: readonly ChapterDocument[]
}
function changed(): never { throw new AppError('CANCELLED', '章节搜索来源已变化，请重试。') }
function invalid(): never { throw new AppError('STORAGE_FAILED', '章节搜索来源无效。') }
function digest(value: unknown): string { return createHash('sha256').update(JSON.stringify(value)).digest('hex') }

/** Main-only bounded capture. Never reads body bytes, never manufactures an empty completed outline. */
export function captureChapterSearchSources(repository: ChapterRepository, bookId: string,
  marks?: (bookId: string) => readonly SearchMark[], tags?: (bookId: string) => readonly Tag[],
  bookmarks?: (bookId: string) => readonly SearchBookmark[], author?: (bookId: string) => string | null): ChapterSearchSources {
  const read = () => {
    const chapters = capture(repository, bookId)
    const annotated = marks ? withAnnotationSources(chapters, marks(bookId)) : chapters
    const tagged = tags ? withTagSources(annotated, tags(bookId)) : annotated
    const bookmarked = bookmarks ? withBookmarkSources(tagged, bookmarks(bookId)) : tagged
    return author ? withAuthorSource(bookmarked, author(bookId)) : bookmarked
  }
  return repository.withReadSnapshot ? repository.withReadSnapshot(read) : read()
}
export function withAuthorSource(chapters: ChapterSearchSources, author: string | null): ChapterSearchSources {
  const normalized = author?.trim() ? author.trim() : null
  const locator = Object.freeze(createTxtLocator(0, chapters.contentLength))
  const documents = normalized
    ? Object.freeze([Object.freeze({ field: 'author' as const,
      source: Object.freeze({ id: `${chapters.bookId}:author`, bookId: chapters.bookId, text: normalized, locator }) })])
    : Object.freeze([])
  return Object.freeze({ ...chapters, author: documents,
    revision: normalized ? digest([chapters.revision, 'author', normalized]) : chapters.revision })
}
export function withTagSources(chapters: ChapterSearchSources, tags: readonly Tag[]): ChapterSearchSources {
  const locator = Object.freeze(createTxtLocator(0, chapters.contentLength))
  const documents = tags.map(({ id, name }) => Object.freeze({ field: 'tag' as const,
    source: Object.freeze({ id: 'tag:' + id, bookId: chapters.bookId, text: name, locator }) }))
  return Object.freeze({ ...chapters, tags: Object.freeze(documents),
    revision: tags.length ? digest([chapters.revision, tags.map(tag => [tag.id, tag.name])]) : chapters.revision })
}

function capture(repository: ChapterRepository, bookId: string): ChapterSearchSources {
  if (!isSearchIdentifier(bookId)) invalid()
  const before = repository.getSnapshot(bookId)
  if (!before || before.bookId !== bookId || !isChapterHash(before.contentHash) ||
    !chapterInteger(before.contentLength, MAX_BOOK_BYTES * 2)) invalid()
  const deletedReady = before.format === 'txt' && before.deletedAt !== null && typeof repository.getSearchPage === 'function' &&
    before.analysis !== null && before.analysis.contentHash === before.contentHash &&
    before.analysis.contentLength === before.contentLength && before.analysis.ruleVersion === TXT_CHAPTER_RULE_VERSION
  const ready = (before.format === 'txt' && before.deletedAt === null && before.state === 'ready') || deletedReady
  const analysis = ready ? before.analysis : null
  if (ready && (!analysis || analysis.contentHash !== before.contentHash || analysis.contentLength !== before.contentLength ||
    analysis.ruleVersion !== TXT_CHAPTER_RULE_VERSION || !isChapterGeneration(analysis.generation) ||
    !chapterInteger(analysis.chapterCount, MAX_TXT_CHAPTERS))) invalid()
  const documents: ChapterDocument[] = []
  if (analysis) {
    let afterOrder: number | null = null, previousOrder = -1
    const readPage = deletedReady
      ? (req: Parameters<ChapterRepository['getPage']>[1]) => repository.getSearchPage!(bookId, req)
      : (req: Parameters<ChapterRepository['getPage']>[1]) => repository.getPage(bookId, req)
    do {
      const page = readPage({ afterOrder, limit: MAX_CHAPTER_PAGE_SIZE, includeHidden: false,
        expectedGeneration: analysis.generation })
      if (!page || page.generation !== analysis.generation || !Array.isArray(page.items) || page.items.length > MAX_CHAPTER_PAGE_SIZE ||
        !(page.nextOrder === null || chapterInteger(page.nextOrder, MAX_TXT_CHAPTERS - 1)) ||
        (page.items.length === 0 && page.nextOrder !== null)) invalid()
      for (const item of page.items) {
        if (item.bookId !== bookId || item.hidden !== false || !chapterInteger(item.order, MAX_TXT_CHAPTERS - 1) ||
          item.order <= previousOrder || !isChapterTitle(item.title) ||
          !isChapterLocator(item.start, before.contentLength) || !isChapterLocator(item.end, before.contentLength) ||
          item.start.offset >= item.end.offset || item.id !== createTxtChapterId(bookId, before.contentHash, item.start.offset)) invalid()
        documents.push(Object.freeze({ field: 'chapter', source: Object.freeze({ id: item.id, bookId, text: item.title,
          locator: Object.freeze({ ...item.start }) }) }))
        previousOrder = item.order
        if (documents.length > MAX_TXT_CHAPTERS || documents.length > analysis.chapterCount) invalid()
      }
      if (page.nextOrder !== null && page.nextOrder !== previousOrder) invalid()
      afterOrder = page.nextOrder
    } while (afterOrder !== null)
  }
  const after = repository.getSnapshot(bookId)
  if (!after || after.bookId !== before.bookId || after.contentHash !== before.contentHash ||
    after.contentLength !== before.contentLength || after.format !== before.format ||
    after.deletedAt !== before.deletedAt || after.state !== before.state ||
    (after.analysis?.generation ?? null) !== (before.analysis?.generation ?? null)) changed()
  return sources(bookId, before.contentHash, before.contentLength, analysis?.generation ?? null, documents)
}

/** Match replace()'s stable IDs and hidden-choice projection before the write transaction. */
export function stagedChapterSearchSources(bookId: string, contentHash: string, outline: TxtChapterOutline,
  generation: string, hiddenOffsets?: ReadonlySet<number>): ChapterSearchSources {
  if (!isChapterGeneration(generation) || outline.ruleVersion !== TXT_CHAPTER_RULE_VERSION) invalid()
  const documents: ChapterDocument[] = []
  for (const { start, title } of outline.chapters) {
    if (hiddenOffsets?.has(start.offset)) continue
    documents.push({ field: 'chapter', source: { id: createTxtChapterId(bookId, contentHash, start.offset),
      bookId, text: title, locator: start } })
  }
  return sources(bookId, contentHash, outline.contentLength, generation, documents)
}

function sources(bookId: string, contentHash: string, contentLength: number, generation: string | null,
  documents: ChapterDocument[]): ChapterSearchSources {
  const revision = digest([bookId, contentHash, contentLength, generation,
    generation ? TXT_CHAPTER_RULE_VERSION : null, documents.map(({ source }) => [source.id, source.text, source.locator.offset])])
  return Object.freeze({ bookId, contentHash, contentLength,
    state: generation ? 'ready' : 'pending', generation, revision, documents: Object.freeze(documents) })
}
