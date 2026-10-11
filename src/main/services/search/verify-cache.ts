import { AppError } from '../errors'
import { SearchCacheFiles, type CacheFile } from './cache-files'
import { runIndexWorker } from './worker-client'

/** Deep verification happens off Main, on a private copy, with the original physical snapshot pinned. */
export async function verifyPublishedSearchCache(userData: string, workerFile: string,
  book: { readonly id: string; readonly contentHash: string; readonly title?: string; readonly contentLength?: number }, signal: AbortSignal,
  reportProgress: (completed: number, total: number) => void = () => undefined): Promise<CacheFile | null> {
  if (signal.aborted) throw new AppError('CANCELLED', '索引检查已取消。')
  const cache = await SearchCacheFiles.open(userData), previous = await cache.inspectPublished(book.id)
  if (!previous) return null
  const workspace = await cache.create(book.id, book.contentHash)
  try {
    await workspace.seedFrom(previous, signal)
    const reserved = await workspace.assertOwned()
    await runIndexWorker(workerFile, { schemaVersion: 1, mode: 'integrity', filename: workspace.filename,
      dev: String(reserved.dev), ino: String(reserved.ino), bookId: book.id, contentHash: book.contentHash, documents: [],
      ...(book.title === undefined || book.contentLength === undefined ? {} : { expectedFacts: { title: book.title, contentLength: book.contentLength } }) }, signal, reportProgress)
    const after = await cache.inspectPublished(book.id)
    if (!after || (['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'] as const).some((key) => after.identity[key] !== previous.identity[key])) {
      throw new AppError('STORAGE_FAILED', '索引快照已变化，请重试检查。')
    }
    return previous
  } finally { await workspace.cleanup() }
}
