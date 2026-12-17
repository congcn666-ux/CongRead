import { Worker } from 'node:worker_threads'
import type { EncodingAnchor, EncodingMatch } from '../../shared/encoding'
import { AppError } from './errors'

function cancelled(): AppError {
  return new AppError('CANCELLED', '编码切换已取消。')
}

function failed(): AppError {
  return new AppError('STORAGE_FAILED', '编码定位匹配失败，可稍后重试。')
}

export async function runEncodingWorker(workerFile: string, before: string, after: string,
  anchors: readonly EncodingAnchor[], signal: AbortSignal): Promise<EncodingMatch[]> {
  if (signal.aborted) throw cancelled()

  return new Promise((resolve, reject) => {
    let worker: Worker
    try {
      worker = new Worker(workerFile, { workerData: { before, after, anchors } })
    } catch {
      reject(failed())
      return
    }

    let result: EncodingMatch[] | undefined
    let invalid = false
    const cancel = () => { void worker.terminate() }
    const fail = () => {
      invalid = true
      cancel()
    }
    worker.once('error', fail)
    worker.once('messageerror', fail)
    worker.on('message', (message: unknown) => {
      if (result || !Array.isArray(message) || message.length !== anchors.length) {
        fail()
        return
      }
      result = message
    })
    // Settle only after the worker has exited, including when cancellation terminates it.
    worker.once('exit', (code) => {
      signal.removeEventListener('abort', cancel)
      if (signal.aborted) reject(cancelled())
      else if (code !== 0 || invalid || !result) reject(failed())
      else resolve(result)
    })
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) cancel()
  })
}
