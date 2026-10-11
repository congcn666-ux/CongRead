import { Worker } from 'node:worker_threads'
import { AppError } from '../errors'
import { isIndexWorkerMessage, type IndexWorkerInput } from './worker-protocol'

export async function runIndexWorker(workerFile: string, input: Omit<IndexWorkerInput, 'cancellation'>,
  signal: AbortSignal, reportProgress: (completed: number, total: number) => void): Promise<void> {
  if (signal.aborted) throw new AppError('CANCELLED', '索引任务已取消。')
  const cancellation = new SharedArrayBuffer(4), flag = new Int32Array(cancellation)
  await new Promise<void>((resolve, reject) => {
    let worker: Worker
    try {
      worker = new Worker(workerFile, { workerData: { ...input, cancellation },
        resourceLimits: { maxOldGenerationSizeMb: 192, maxYoungGenerationSizeMb: 32 } })
    } catch { reject(new AppError('STORAGE_FAILED', '搜索索引构建失败，可稍后重试。')); return }
    let completed = false, failed = false, cancelling: ReturnType<typeof setTimeout> | undefined
    let last = 0, total: number | undefined
    const cancel = () => {
      Atomics.store(flag, 0, 1)
      cancelling ??= setTimeout(() => { void worker.terminate() }, 2000)
    }
    const timeout = setTimeout(() => { failed = true; void worker.terminate() }, 60_000)
    const fail = () => { failed = true; void worker.terminate() }
    worker.on('error', fail)
    worker.on('message', (message: unknown) => {
      if (!isIndexWorkerMessage(message) || completed) { fail(); return }
      if (message.type === 'progress') {
        if (message.completedUnits < last || (total !== undefined && total !== message.totalUnits)) { fail(); return }
        last = message.completedUnits; total = message.totalUnits
        try { reportProgress(last, total) } catch { fail() }
      } else if (message.type === 'complete') completed = true
      else failed = true
    })
    worker.once('exit', (code) => {
      clearTimeout(timeout); if (cancelling) clearTimeout(cancelling)
      signal.removeEventListener('abort', cancel)
      if (signal.aborted) reject(new AppError('CANCELLED', '索引任务已取消。'))
      else if (code !== 0 || failed || !completed) reject(new AppError('STORAGE_FAILED', '搜索索引构建失败，可稍后重试。'))
      else resolve()
    })
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) cancel()
  })
}
