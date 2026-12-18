import { lstat } from 'node:fs/promises'
import path from 'node:path'
import { createEpubLocator } from '../../../shared/locator'
import type { Book } from '../../../shared/models'
import { DatabaseConnection } from '../../db/connection'
import { EpubBookStore, EpubFormatAdapter, TxtFormatAdapter } from '../../formats'
import { spineRootCfi } from '../../formats/epub/cfi'
import { AppError } from '../errors'
import type { LibraryRepositoryContract } from '../repository-contracts'
import type { PostImportProcessor } from '../import/post-processing-queue'
import { openCanonicalTextSource } from '../import/source'
import { IMPORT_DIRECTORY_ID, IMPORT_INTENT_FILE, IMPORT_OWNER_FILE } from '../import/workspace'
import { SearchCacheFiles, type SearchCacheWorkspace } from './cache-files'
import { SearchRepository } from './repository'
import { runIndexWorker } from './worker-client'
import { indexExpectedFacts, type IndexWorkerInput } from './worker-protocol'
import type { ChapterSearchSources } from './chapter-sources'

function cancelled(signal: AbortSignal): void {
  if (signal.aborted) throw new AppError('CANCELLED', '索引任务已取消。')
}
export async function readCanonical(userDataPath: string, book: Book, signal: AbortSignal): Promise<string> {
  const directory = path.join(userDataPath, 'books', book.id)
  for (const name of [IMPORT_OWNER_FILE, IMPORT_INTENT_FILE]) {
    try { await lstat(path.join(directory, name)) } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') continue
      throw error
    }
    throw new AppError('STORAGE_FAILED', '书籍导入尚未完成。')
  }
  return readCanonicalFile(path.join(directory, 'content.txt'), directory, book, signal)
}

export async function readCanonicalFile(filename: string, directory: string, book: Book, signal: AbortSignal): Promise<string> {
  const source = await openCanonicalTextSource(filename, directory)
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }), parts: string[] = []
    for await (const bytes of source.readChunks(signal)) parts.push(decoder.decode(bytes, { stream: true }))
    parts.push(decoder.decode())
    cancelled(signal)
    const text = parts.join('')
    if (text.length !== book.contentLength) throw new AppError('STORAGE_FAILED', '书籍内容已变更，请重试索引。')
    return text
  } finally { await source.close() }
}

export async function collectEpubIndexDocuments(
  userDataPath: string,
  book: Book,
  signal: AbortSignal,
  store?: EpubBookStore,
): Promise<IndexWorkerInput['documents']> {
  const epubStore = store ?? new EpubBookStore(userDataPath)
  const adapter = new EpubFormatAdapter(epubStore)
  const documents: IndexWorkerInput['documents'][number][] = []
  const loaded = await epubStore.open(book.id, signal)
  for await (const source of adapter.getSearchDocuments(book.id)) {
    documents.push({ field: 'body', source })
  }
  const rootLocator = Object.freeze(createEpubLocator(spineRootCfi(0), 0))
  if (book.title.trim()) {
    documents.push({ field: 'title', source: { id: `${book.id}:title`, bookId: book.id, text: book.title, locator: rootLocator } })
  }
  if (book.author?.trim()) {
    documents.push({ field: 'author', source: { id: `${book.id}:author`, bookId: book.id, text: book.author.trim(), locator: rootLocator } })
  }
  if (book.description?.trim()) {
    documents.push({ field: 'description', source: { id: `${book.id}:description`, bookId: book.id, text: book.description.trim(), locator: rootLocator } })
  }
  for (const chapter of loaded.navigation) {
    if (!chapter.title.trim()) continue
    documents.push({ field: 'chapter', source: { id: chapter.id, bookId: book.id, text: chapter.title, locator: chapter.locator } })
  }
  return documents
}

/** Real index processor: private worker computation -> fresh fact check -> atomic Main publication. */
export function createIndexProcessor(userDataPath: string, library: Pick<LibraryRepositoryContract, 'get' | 'getIndexFactSnapshot'>,
  workerFile: string, options: { readonly force?: boolean; readonly chapters?: (bookId: string) => ChapterSearchSources;
    readonly runWorker?: typeof runIndexWorker; readonly epubStore?: EpubBookStore } = {}): PostImportProcessor {
  const runWorker = options.runWorker ?? runIndexWorker
  return async (job, context) => {
    if (!IMPORT_DIRECTORY_ID.test(job.bookId)) throw new AppError('INVALID_REQUEST', '搜索任务输入无效。')
    cancelled(context.signal)
    const facts = library.getIndexFactSnapshot(job.bookId)
    const book = await library.get(job.bookId)
    if (book.contentHash !== job.contentHash) throw new AppError('CANCELLED', '书籍内容已变更。')
    const isEpub = book.format === 'epub'
    const chapters = !isEpub ? options.chapters?.(book.id) : undefined
    if (chapters && (chapters.bookId !== book.id || chapters.contentHash !== book.contentHash ||
      chapters.contentLength !== book.contentLength)) throw new AppError('CANCELLED', '章节来源已变化。')
    const chapterCurrent = () => {
      if (chapters && options.chapters?.(book.id).revision !== chapters.revision) {
        throw new AppError('CANCELLED', '章节来源已变化。')
      }
    }
    const current = () => {
      cancelled(context.signal)
      if (facts.contentHash !== book.contentHash || facts.contentLength !== book.contentLength || facts.title !== book.title ||
        library.getIndexFactSnapshot(book.id).revision !== facts.revision) throw new AppError('CANCELLED', '书籍事实已变化。')
      chapterCurrent()
    }
    current()
    // Lazily open caches inside the task: cache/worker failure cannot prevent the reading window opening.
    const cache = await SearchCacheFiles.open(userDataPath)
    const previous = await cache.inspectPublished(book.id)
    if (previous && !options.force) {
      const connection = new DatabaseConnection(previous.filename, 1000, 'DELETE').open()
      let ready = false
      try {
        ready = new SearchRepository(connection).getStatus({ ...book,
          ...(chapters ? { chapterRevision: chapters.revision } : {}) }).state === 'ready'
      } finally { connection.close() }
      if (ready) {
        current()
        if (!context.enterFinalize()) throw new AppError('CANCELLED', '索引任务已取消。')
        current()
        return
      }
    }
    let workspace: SearchCacheWorkspace | undefined
    try {
      const documents: IndexWorkerInput['documents'][number][] = []
      if (isEpub) {
        documents.push(...await collectEpubIndexDocuments(userDataPath, book, context.signal, options.epubStore))
      } else {
        const adapter = new TxtFormatAdapter({ read: async (id) => {
          if (id !== book.id) throw new AppError('INVALID_REQUEST', '搜索任务输入无效。')
          return { book, text: await readCanonical(userDataPath, book, context.signal) }
        } })
        for await (const source of adapter.getSearchDocuments(book.id)) documents.push({ field: 'body', source })
        documents.push({ field: 'title', source: { id: `${book.id}:title`, bookId: book.id, text: book.title,
          locator: { schemaVersion: 1, format: 'txt', offset: 0 } } })
        if (chapters) documents.push(...chapters.documents)
        if (chapters?.author) documents.push(...chapters.author)
        if (chapters?.bookmarks) documents.push(...chapters.bookmarks)
        if (chapters?.marks) documents.push(...chapters.marks)
        if (chapters?.tags) documents.push(...chapters.tags)
      }
      cancelled(context.signal)
      current()
      workspace = await cache.create(book.id, book.contentHash)
      const reserved = await workspace.assertOwned()
      const buildUnits = documents.reduce((total, { source }) => total + source.text.length, 0)
      const totalUnits = buildUnits + (chapters ? 3 : 0)
      await runWorker(workerFile, { schemaVersion: 1, filename: workspace.filename,
        dev: String(reserved.dev), ino: String(reserved.ino), bookId: book.id, contentHash: book.contentHash,
        ...(chapters ? { chapterRevision: chapters.revision } : {}), documents },
      context.signal, (completedUnits) => {
        if (!context.reportProgress({ completedUnits, totalUnits })) throw new AppError('CANCELLED', '索引任务已取消。')
      })
      current()
      if (chapters) {
        await runWorker(workerFile, { schemaVersion: 1, mode: 'integrity', filename: workspace.filename,
          dev: String(reserved.dev), ino: String(reserved.ino), bookId: book.id, contentHash: book.contentHash, documents: [],
          expectedFacts: indexExpectedFacts(book.title, book.contentLength, chapters) },
        context.signal, (phase) => {
          if (!context.reportProgress({ completedUnits: buildUnits + phase, totalUnits })) throw new AppError('CANCELLED', '索引任务已取消。')
        })
        current()
      }
      await workspace.publish(() => {
        current()
        if (!context.enterCommit()) return false
        current()
        return true
      }, previous, context.signal)
      current()
      if (!context.enterFinalize()) throw new AppError('STORAGE_FAILED', '索引任务未完成。')
      current()
    } finally { await workspace?.cleanup() }
  }
}
