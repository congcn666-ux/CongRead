import { AppError } from '../errors'
import { SearchCacheFiles, type CacheFile } from './cache-files'
import { runIndexWorker } from './worker-client'
import type { ChapterSearchSources } from './chapter-sources'

/** Deep verification happens off Main, on a private copy, with the original physical snapshot pinned. */
export async function verifyPublishedSearchCache(userData: string, workerFile: string,
  book: { readonly id: string; readonly contentHash: string; readonly title?: string; readonly contentLength?: number }, signal: AbortSignal,
  reportProgress: (completed: number, total: number) => void = () => undefined,
  chapters?: ChapterSearchSources): Promise<CacheFile | null> {
  if (signal.aborted) throw new AppError('CANCELLED', '索引检查已取消。')
  if (chapters && (chapters.bookId !== book.id || chapters.contentHash !== book.contentHash ||
    chapters.contentLength !== book.contentLength || book.title === undefined)) {
    throw new AppError('CANCELLED', '章节来源已变化。')
  }
  const cache = await SearchCacheFiles.open(userData), previous = await cache.inspectPublished(book.id)
  if (!previous) return null
  const workspace = await cache.create(book.id, book.contentHash)
  try {
    await workspace.seedFrom(previous, signal)
    const reserved = await workspace.assertOwned()
    await runIndexWorker(workerFile, { schemaVersion: 1, mode: 'integrity', filename: workspace.filename,
      dev: String(reserved.dev), ino: String(reserved.ino), bookId: book.id, contentHash: book.contentHash, documents: [],
      ...(book.title === undefined || book.contentLength === undefined ? {} : { expectedFacts: {
        title: book.title, contentLength: book.contentLength,
        ...(chapters ? { chapterRevision: chapters.revision,
          chapters: chapters.documents.map(({ source }) => ({ id: source.id, title: source.text, offset: source.locator.offset })) } : {}),
      } }) }, signal, reportProgress)
    const after = await cache.inspectPublished(book.id)
    if (!after || (['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'] as const).some((key) => after.identity[key] !== previous.identity[key])) {
      throw new AppError('STORAGE_FAILED', '索引快照已变化，请重试检查。')
    }
    return previous
  } finally { await workspace.cleanup() }
}
