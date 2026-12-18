import { getDocument, PDFWorker, version } from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'

export const pdfEngineVersion = version

/** PDF.js takes ownership of the transferred buffer. Never transfer the caller's copy. */
export function openPdf(bytes: Uint8Array) {
  const port = new Worker(workerUrl, { type: 'module', name: 'congread-pdf' })
  const worker = PDFWorker.create({ port })
  let closed = false
  const release = () => {
    worker.destroy()
    port.terminate()
  }
  try {
    const task = getDocument({
      data: new Uint8Array(bytes), worker, enableXfa: false, useWasm: false,
      useWorkerFetch: false, maxImageSize: 32_000_000,
    })
    const failure = new Promise<never>((_, reject) => {
      port.onerror = () => reject(new Error('PDF 工作线程无法启动'))
    })
    return {
      ready: Promise.race([task.promise, failure]),
      async close() {
        if (closed) return
        closed = true
        try { await task.destroy() } finally { release() }
      },
    }
  } catch (error) {
    release()
    throw error
  }
}
