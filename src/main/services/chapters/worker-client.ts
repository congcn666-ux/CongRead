import { Worker } from 'node:worker_threads'
import { AppError } from '../errors'
import { TXT_CHAPTER_RULE_VERSION } from './scoring'
import { parseChapterWorkerInput, parseChapterWorkerMessage, type ChapterWorkerInput, type ChapterWorkerResult } from './worker-protocol'

function cancelled(): AppError { return new AppError('CANCELLED', '章节分析已取消。') }
function failed(): AppError { return new AppError('STORAGE_FAILED', '章节分析失败，可稍后重试。') }
/** Resolve only after the real worker exits; cancellation never releases a live worker. */
export async function runChapterWorker(workerFile: string, input: Omit<ChapterWorkerInput, 'cancellation'>,
  signal: AbortSignal, reportProgress: (completed: number, total: number) => void,
  options: { readonly timeoutMs?: number } = {}): Promise<ChapterWorkerResult> {
  if (signal.aborted) throw cancelled()
  const timeoutMs = options.timeoutMs ?? 60_000
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) throw new AppError('INVALID_REQUEST', '章节线程期限无效。')
  const cancellation = new SharedArrayBuffer(4), flag = new Int32Array(cancellation)
  const request = parseChapterWorkerInput({ ...input, cancellation }), total = Math.max(1, request.contentLength * 2)
  return new Promise<ChapterWorkerResult>((resolve, reject) => {
    let worker: Worker
    try { worker = new Worker(workerFile, { workerData: request,
      resourceLimits: { maxOldGenerationSizeMb: 192, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 } }) }
    catch { reject(failed()); return }
    let result: ChapterWorkerResult | undefined, terminal = false, invalid = false, last = -1
    let cancellationTimer: ReturnType<typeof setTimeout> | undefined
    const fail = () => { invalid = true; void worker.terminate() }
    const cancel = () => {
      Atomics.store(flag, 0, 1)
      cancellationTimer ??= setTimeout(() => { void worker.terminate() }, 2000)
    }
    const timeout = setTimeout(fail, timeoutMs)
    worker.on('error', fail); worker.on('messageerror', fail)
    worker.on('message', (value: unknown) => {
      if (terminal || invalid) { fail(); return }
      try {
        const message = parseChapterWorkerMessage(value)
        if (message.type === 'progress') {
          if (message.totalUnits !== total || message.completedUnits < last || (last === -1 && message.completedUnits !== 0)) { fail(); return }
          last = message.completedUnits; reportProgress(last, total)
        } else {
          terminal = true
          if (message.type !== 'complete') { fail(); return }
          if (last !== total || message.result.bookId !== request.bookId || message.result.contentHash !== request.contentHash ||
            message.result.outline.contentLength !== request.contentLength || message.result.outline.ruleVersion !== TXT_CHAPTER_RULE_VERSION) { fail(); return }
          result = message.result
        }
      } catch { fail() }
    })
    worker.once('exit', (code) => {
      clearTimeout(timeout); if (cancellationTimer) clearTimeout(cancellationTimer)
      signal.removeEventListener('abort', cancel)
      if (signal.aborted) reject(cancelled())
      else if (code !== 0 || invalid || !result) reject(failed())
      else resolve(result)
    })
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) cancel()
  })
}
