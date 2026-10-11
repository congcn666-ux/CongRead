import { lstat } from 'node:fs/promises'
import path from 'node:path'
import type { Book } from '../../../shared/models'
import { DatabaseConnection } from '../../db/connection'
import { TxtFormatAdapter } from '../../formats'
import { AppError } from '../errors'
import type { LibraryRepositoryContract } from '../repository-contracts'
import type { PostImportProcessor } from '../import/post-processing-queue'
import { openImportSource } from '../import/source'
import { IMPORT_DIRECTORY_ID, IMPORT_INTENT_FILE, IMPORT_OWNER_FILE } from '../import/workspace'
import { SearchCacheFiles, type SearchCacheWorkspace } from './cache-files'
import { SearchRepository } from './repository'
import { runIndexWorker } from './worker-client'
import type { IndexWorkerInput } from './worker-protocol'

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
  const source = await openImportSource(path.join(directory, 'content.txt'), { allowedRoot: directory })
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

/** Real index processor: private worker computation -> fresh fact check -> atomic Main publication. */
export function createIndexProcessor(userDataPath: string, library: Pick<LibraryRepositoryContract, 'get'>,
  workerFile: string, options: { readonly force?: boolean } = {}): PostImportProcessor {
  return async (job, context) => {
    if (!IMPORT_DIRECTORY_ID.test(job.bookId)) throw new AppError('INVALID_REQUEST', '搜索任务输入无效。')
    cancelled(context.signal)
    const book = await library.get(job.bookId)
    if (book.contentHash !== job.contentHash) throw new AppError('CANCELLED', '书籍内容已变更。')
    // Lazily open caches inside the task: cache/worker failure cannot prevent the reading window opening.
    const cache = await SearchCacheFiles.open(userDataPath)
    const previous = await cache.inspectPublished(book.id)
    if (previous && !options.force) {
      const connection = new DatabaseConnection(previous.filename, 1000, 'DELETE').open()
      let ready = false
      try {
        ready = new SearchRepository(connection).getStatus(book).state === 'ready'
      } finally { connection.close() }
      if (ready) {
        const current = await library.get(book.id)
        if (current.contentHash !== book.contentHash || !context.enterFinalize()) throw new AppError('CANCELLED', '索引任务已取消。')
        return
      }
    }
    let workspace: SearchCacheWorkspace | undefined
    try {
      const adapter = new TxtFormatAdapter({ read: async (id) => {
        if (id !== book.id) throw new AppError('INVALID_REQUEST', '搜索任务输入无效。')
        return { book, text: await readCanonical(userDataPath, book, context.signal) }
      } })
      const documents: IndexWorkerInput['documents'][number][] = []
      for await (const source of adapter.getSearchDocuments(book.id)) documents.push({ field: 'body', source })
      documents.push({ field: 'title', source: { id: `${book.id}:title`, bookId: book.id, text: book.title,
        locator: { schemaVersion: 1, format: 'txt', offset: 0 } } })
      cancelled(context.signal)
      workspace = await cache.create(book.id, book.contentHash)
      const reserved = await workspace.assertOwned()
      await runIndexWorker(workerFile, { schemaVersion: 1, filename: workspace.filename,
        dev: String(reserved.dev), ino: String(reserved.ino), bookId: book.id, contentHash: book.contentHash, documents },
      context.signal, (completedUnits, totalUnits) => {
        if (!context.reportProgress({ completedUnits, totalUnits })) throw new AppError('CANCELLED', '索引任务已取消。')
      })
      const current = await library.get(book.id)
      if (current.contentHash !== book.contentHash || current.contentLength !== book.contentLength || current.title !== book.title) {
        throw new AppError('CANCELLED', '书籍内容已变更。')
      }
      cancelled(context.signal)
      await workspace.publish(context.enterCommit)
      if (!context.enterFinalize()) throw new AppError('STORAGE_FAILED', '索引任务未完成。')
    } finally { await workspace?.cleanup() }
  }
}
