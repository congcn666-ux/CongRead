import { randomUUID } from 'node:crypto'
import type { SqliteChaptersRepository } from '../../db/chapters-repository'
import { AppError } from '../errors'
import type { PostImportProcessor } from '../import/post-processing-queue'
import { normalizeImportPath } from '../import/source'
import { openChapterCanonical, sameChapterSource } from './canonical-capability'
import { chapterKeys, chapterRecord, isChapterGeneration, isChapterHash } from './outline-validation'
import { TXT_CHAPTER_RULE_VERSION } from './scoring'
import { runChapterWorker } from './worker-client'
import { parseChapterWorkerMessage } from './worker-protocol'

function cancelled(): never { throw new AppError('CANCELLED', '章节分析已取消或书籍事实已变化。') }
function failed(): AppError { return new AppError('STORAGE_FAILED', '章节分析失败，可稍后重试。') }

/** Worker exit -> fresh read-only capability/facts -> synchronous Main transaction. */
export function createChapterProcessor(userData: string, repository: Pick<SqliteChaptersRepository, 'getSnapshot' | 'replace'>,
  workerFile: string, options: { readonly runWorker?: typeof runChapterWorker;
    readonly onCommitted?: (bookId: string) => void } = {}): PostImportProcessor {
  const root = normalizeImportPath(userData), runWorker = options.runWorker ?? runChapterWorker
  return async (job, context) => {
    if (!chapterRecord(job) || !chapterKeys(job, ['bookId', 'contentHash']) ||
      !isChapterGeneration(job.bookId) || !isChapterHash(job.contentHash)) throw new AppError('INVALID_REQUEST', '章节任务输入无效。')
    const { bookId, contentHash } = job
    try {
      if (context.signal.aborted) cancelled()
      const captured = repository.getSnapshot(bookId), contentLength = captured.contentLength
      const expectedGeneration = captured.analysis?.generation ?? null
      const current = () => {
        if (context.signal.aborted) cancelled()
        const book = repository.getSnapshot(bookId)
        if (book.format !== 'txt' || book.deletedAt !== null || book.contentHash !== contentHash ||
          book.contentLength !== contentLength || (book.analysis?.generation ?? null) !== expectedGeneration) cancelled()
        if (book.analysis && book.analysis.ruleVersion > TXT_CHAPTER_RULE_VERSION) throw failed()
      }
      current()
      const value = await runWorker(workerFile, { schemaVersion: 1, userData: root, bookId, contentHash, contentLength }, context.signal,
        (completedUnits, totalUnits) => { if (!context.reportProgress({ completedUnits, totalUnits })) cancelled() })
      // Validate even an injected worker; the transaction must not rely on TS assertions.
      let message: ReturnType<typeof parseChapterWorkerMessage>
      try { message = parseChapterWorkerMessage({ type: 'complete', result: value }) } catch { throw failed() }
      if (message.type !== 'complete' || message.result.bookId !== bookId || message.result.contentHash !== contentHash ||
        message.result.outline.contentLength !== contentLength || message.result.outline.ruleVersion !== TXT_CHAPTER_RULE_VERSION) throw failed()
      const result = message.result, generation = randomUUID()
      current()
      const capability = openChapterCanonical(root, bookId)
      try {
        if (!sameChapterSource(capability.source, result.source)) throw failed()
        capability.assertCurrent(); current()
        if (!context.enterCommit()) cancelled()
        // enterCommit notifies listeners synchronously. Recheck after that re-entrant boundary.
        capability.assertCurrent(); current()
        repository.replace({ bookId, contentHash, expectedGeneration, generation, outline: result.outline }, capability.assertCurrent)
        // The fact transaction is committed, even if finalization/acknowledgement later fails.
        // A cache notification cannot roll back that fact or turn its commit into an apparent failure.
        try { options.onCommitted?.(bookId) } catch { /* Startup's full cache check recovers missed hints. */ }
        if (!context.enterFinalize()) throw failed()
      } finally { capability.close() }
    } catch (error) {
      if (error instanceof AppError) throw error
      throw failed()
    }
  }
}
