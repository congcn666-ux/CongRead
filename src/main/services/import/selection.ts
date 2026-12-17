import type { Book, Result } from '../../../shared/models'
import type { BookImportService } from '../book-import-service'
import { asResult } from '../errors'

/** Each import opens its own checked ImportSource, then closes it before the next item. */
export async function importSelection(service: Pick<BookImportService, 'import'>, paths: readonly string[]) {
  if (paths.length === 0) return null
  if (paths.length === 1) return service.import(paths[0]!)
  const results: Result<Book>[] = []
  for (const filePath of paths) {
    results.push(await asResult(() => service.import(filePath), '无法导入所选书籍。'))
  }
  return results
}
