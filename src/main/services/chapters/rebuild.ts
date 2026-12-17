import { randomUUID } from 'node:crypto'
import type { Book } from '../../../shared/models'
import type { ReplaceTxtChaptersInput } from '../../db/chapters-repository'
import { AppError } from '../errors'
import { openChapterStage, sameChapterSource } from './canonical-capability'
import { runChapterWorker } from './worker-client'
import { chapterStageUserData } from './worker-protocol'

export type PreparedRebuiltChapters = Omit<ReplaceTxtChaptersInput, 'expectedGeneration'>

/** Build and verify the new outline before the caller's synchronous publication transaction. */
export async function prepareRebuiltChapters(workerFile: string, file: string, book: Book,
  signal: AbortSignal): Promise<PreparedRebuiltChapters> {
  const { id: bookId, contentHash, contentLength } = book
  try {
    if (signal.aborted) throw new AppError('CANCELLED', '章节分析已取消。')
    const userData = chapterStageUserData(file, bookId)
    const result = await runChapterWorker(workerFile, {
      schemaVersion: 1, userData, bookId, contentHash, contentLength, stagedFile: file,
    }, signal, () => undefined)
    if (signal.aborted) throw new AppError('CANCELLED', '章节分析已取消。')
    const capability = openChapterStage(file, bookId)
    try {
      if (!sameChapterSource(capability.source, result.source)) throw new Error('Stage changed')
      capability.assertCurrent()
      return Object.freeze({ bookId, contentHash, generation: randomUUID(), outline: result.outline })
    } finally { capability.close() }
  } catch (error) {
    if (error instanceof AppError) throw error
    throw new AppError('STORAGE_FAILED', '章节分析失败，可稍后重试。')
  }
}
