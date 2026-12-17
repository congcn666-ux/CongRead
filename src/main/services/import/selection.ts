import type { Book, Result } from '../../../shared/models'
import type { SqliteImportJobs } from '../../db/import-jobs'
import type { BookImportService } from '../book-import-service'
import { asResult } from '../errors'

/** Each import opens its own checked ImportSource, then closes it before the next item. */
export async function importSelection(service: Pick<BookImportService, 'import'>, paths: readonly string[], jobs?: SqliteImportJobs) {
  if (paths.length === 0) return null
  if (paths.length === 1) return service.import(paths[0]!)
  const results: Result<Book>[] = []
  const job = jobs?.create(paths.map(filePath => ({ filePath })))
  for (const [index, filePath] of paths.entries()) {
    const itemId = job?.items[index]
    if (job && itemId) jobs!.start(job.id, itemId)
    const result = await asResult(() => service.import(filePath, { itemId }), '无法导入所选书籍。')
    if (job && itemId) jobs!.finish(job.id, itemId, result)
    results.push(result)
  }
  return results
}
