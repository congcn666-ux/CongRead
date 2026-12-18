import type { BookFormat } from '../../../shared/domain'
import type { EpubBookStore } from '../../formats'
import { AppError } from '../errors'
import type { LibraryRepositoryContract } from '../repository-contracts'
import type { PostImportProcessor } from '../import/post-processing-queue'
import { IMPORT_DIRECTORY_ID } from '../import/workspace'
import { SearchCacheFiles, type SearchCacheWorkspace } from './cache-files'
import type { Book } from '../../../shared/models'
import { collectEpubIndexDocuments, readCanonical } from './index-processor'
import { runIndexWorker } from './worker-client'
import { indexExpectedFacts, type IndexWorkerInput } from './worker-protocol'
import type { ChapterSearchSources } from './chapter-sources'

/** Rebuild current book facts in a private cache, with optional committed chapter sources. */
export function createRebuildIndexProcessor(userData: string,
  library: Pick<LibraryRepositoryContract, 'getForImportRecovery' | 'getIndexFactSnapshot'>, workerFile: string,
  options: { readonly runWorker?: typeof runIndexWorker; readonly chapters?: (bookId: string) => ChapterSearchSources;
    readonly supportedFormats?: readonly BookFormat[]; readonly epubStore?: EpubBookStore } = {}): PostImportProcessor {
  const runWorker = options.runWorker ?? runIndexWorker
  const supported = options.supportedFormats ?? ['txt']
  return async (job, context) => {
    const cancelled = (): never => { throw new AppError('CANCELLED', '索引重建已取消或书籍事实已变化。') }
    if (!IMPORT_DIRECTORY_ID.test(job.bookId)) throw new AppError('INVALID_REQUEST', '索引重建请求无效。')
    if (context.signal.aborted) cancelled()
    const facts = library.getIndexFactSnapshot(job.bookId)
    if (!supported.includes(facts.format)) throw new AppError('UNSUPPORTED_FILE', '此格式暂不支持索引重建。')
    if (facts.contentHash !== job.contentHash) cancelled()
    const isEpub = facts.format === 'epub'
    const chapters = !isEpub ? options.chapters?.(facts.id) : undefined
    if (chapters && (chapters.bookId !== facts.id || chapters.contentHash !== facts.contentHash ||
      chapters.contentLength !== facts.contentLength)) cancelled()
    const chapterCurrent = () => { if (chapters && options.chapters?.(facts.id).revision !== chapters.revision) cancelled() }
    const current = () => {
      if (context.signal.aborted || library.getIndexFactSnapshot(facts.id).revision !== facts.revision) cancelled()
      chapterCurrent()
    }
    const progress = (completedUnits: number) => {
      if (!context.reportProgress({ completedUnits, totalUnits: 6 })) cancelled()
    }
    progress(0)
    const book = await library.getForImportRecovery(facts.id)
    current()
    if (book.contentHash !== facts.contentHash || book.title !== facts.title || book.contentLength !== facts.contentLength) cancelled()
    const cache = await SearchCacheFiles.open(userData), previous = await cache.inspectRepairTarget(facts.id)
    const workspace = await cache.create(book.id, book.contentHash)
    try {
      if (isEpub) {
        const documents = await collectEpubIndexDocuments(userData, book, context.signal, options.epubStore)
        current(); progress(1)
        const reserved = await workspace.assertOwned()
        await runWorker(workerFile, {
          schemaVersion: 1, filename: workspace.filename, dev: String(reserved.dev), ino: String(reserved.ino),
          bookId: book.id, contentHash: book.contentHash, documents,
        }, context.signal, () => progress(3))
        current(); progress(5)
      } else {
        const text = await readCanonical(userData, book, context.signal)
        current(); progress(1)
        await buildVerifiedSearchCache(workspace, workerFile, book, text, chapters, context.signal, runWorker, current, progress)
      }
      await workspace.publishRepair(() => {
        current()
        if (!context.enterCommit()) return false
        current()
        return true
      }, previous, context.signal)
      current()
      progress(6)
      if (!context.enterFinalize()) throw new AppError('STORAGE_FAILED', '索引重建未完成。')
      current()
    } finally { await workspace.cleanup() }
  }
}

export async function buildVerifiedSearchCache(workspace: SearchCacheWorkspace, workerFile: string, book: Book, text: string,
  chapters: ChapterSearchSources | undefined, signal: AbortSignal, runWorker = runIndexWorker,
  current: () => void = () => undefined, progress: (units: number) => void = () => undefined): Promise<void> {
  const reserved = await workspace.assertOwned()
  const capability = { schemaVersion: 1 as const, filename: workspace.filename, dev: String(reserved.dev), ino: String(reserved.ino),
    bookId: book.id, contentHash: book.contentHash }
  const documents: IndexWorkerInput['documents'] = [
    { field: 'body', source: { id: `${book.id}:body`, bookId: book.id, text, locator: { schemaVersion: 1, format: 'txt', offset: 0 } } },
    { field: 'title', source: { id: `${book.id}:title`, bookId: book.id, text: book.title, locator: { schemaVersion: 1, format: 'txt', offset: 0 } } },
    ...(chapters?.documents ?? []),
    ...(chapters?.author ?? []),
    ...(chapters?.bookmarks ?? []),
    ...(chapters?.marks ?? []),
    ...(chapters?.tags ?? []),
  ]
  await runWorker(workerFile, { ...capability, ...(chapters ? { chapterRevision: chapters.revision } : {}), documents }, signal, () => progress(1))
  current(); progress(2)
  await runWorker(workerFile, { ...capability, mode: 'integrity', documents: [],
    expectedFacts: indexExpectedFacts(book.title, book.contentLength, chapters) },
  signal, (phase) => progress(2 + phase))
  current()
}
