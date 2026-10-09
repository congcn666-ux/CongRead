import type { Book } from '../../../shared/models'

/** Compensation never deletes a different record or a record already modified after insertion. */
export function matchesPendingImport(actual: Book, expected: Book): boolean {
  return actual.id === expected.id && actual.title === expected.title &&
    actual.contentHash === expected.contentHash && actual.contentLength === expected.contentLength &&
    actual.sourceEncoding === expected.sourceEncoding && actual.originalFileName === expected.originalFileName &&
    actual.originalPath === expected.originalPath && actual.importedAt === expected.importedAt &&
    actual.lastReadAt === expected.lastReadAt && actual.progress.anchorOffset === expected.progress.anchorOffset &&
    actual.progress.percentage === expected.progress.percentage && actual.progress.updatedAt === expected.progress.updatedAt
}
