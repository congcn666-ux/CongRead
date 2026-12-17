import type { Book, Result } from '../../../shared/models'
import type { SqliteImportJobs } from '../../db/import-jobs'
import type { BookImportService } from '../book-import-service'
import { AppError, asResult } from '../errors'
import { ImportError } from './errors'
import { toLegacyImportError } from './legacy-errors'
import type { ImportCandidate } from './scan'

export async function importSelection(service: Pick<BookImportService, 'import'>, paths: readonly string[], jobs?: SqliteImportJobs, options: BatchOptions = {}) {
  if (paths.length === 0) return null
  if (paths.length === 1) return service.import(paths[0]!, { signal: options.signal })
  return importCandidates(service, paths.map(filePath => ({ filePath })), { ...options, jobs })
}

export interface BatchOptions {
  jobs?: SqliteImportJobs
  signal?: AbortSignal
  onResult?: (index: number, result: Result<Book>) => void
}

/** One active import and one read-ahead slot. Selection order determines which duplicate wins. */
export async function importCandidates(service: Pick<BookImportService, 'import'>, candidates: readonly ImportCandidate[],
  { jobs, signal, onResult }: BatchOptions = {}) {
  const results: Result<Book>[] = []
  const job = jobs?.create(candidates)
  async function processItem(index: number, previousItem?: Promise<unknown>) {
    const { filePath, allowedRoot, errorCode } = candidates[index]!
    const itemId = job?.items[index]
    if (job && itemId && !jobs!.start(job.id, itemId)) throw new AppError('STORAGE_FAILED', '导入任务状态已变化。')
    const result = await asResult(async () => {
      if (signal?.aborted) throw new AppError('CANCELLED', '已取消导入。')
      if (errorCode) throw toLegacyImportError(new ImportError(errorCode))
      return service.import(filePath, { itemId, allowedRoot, signal, previousItem })
    }, '无法导入所选书籍。')
    if (job && itemId) jobs!.finish(job.id, itemId, result)
    results[index] = result
    onResult?.(index, result)
  }
  for (let index = 0; index < candidates.length; index += 2) {
    const first = processItem(index)
    const second = index + 1 < candidates.length ? processItem(index + 1, first) : undefined
    const settled = await Promise.allSettled([first, second])
    for (const item of settled) if (item.status === 'rejected') throw item.reason
  }
  return results
}
