import { getDocument, PDFWorker, VerbosityLevel, version } from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { assertPdfHeader, pdfError, readPdfSummary } from '../../../shared/pdf/inspection'
export * from './cache'
export * from './locator'
export * from './renderer'
export * from './text-layer'
export * from './view-state'

export const pdfEngineVersion = version

/** PDF.js takes ownership of the transferred buffer. Never transfer the caller's copy. */
export function openPdf(bytes: Uint8Array) {
  assertPdfHeader(bytes)
  const port = new Worker(workerUrl, { type: 'module', name: 'congread-pdf' })
  let worker: PDFWorker | undefined
  const release = () => {
    port.onerror = null
    try { worker?.destroy() } finally { port.terminate() }
  }
  try {
    worker = PDFWorker.create({ port })
    const task = getDocument({
      data: new Uint8Array(bytes), worker, enableXfa: false, useWasm: false,
      useWorkerFetch: false, maxImageSize: 32_000_000, verbosity: VerbosityLevel.ERRORS,
    })
    const failure = new Promise<never>((_, reject) => {
      port.onerror = () => reject(new Error('PDF 工作线程无法启动'))
    })
    let closing: Promise<void> | undefined
    const close = () => closing ??= Promise.resolve().then(() => task.destroy()).finally(release)
    const ready = Promise.race([task.promise, failure]).catch(error => {
      // A rejected session may stay mounted on the error screen.
      void close().catch(() => undefined)
      throw pdfError(error)
    })
    return { ready, close }
  } catch (error) {
    release()
    throw pdfError(error)
  }
}

export async function inspectPdf(bytes: Uint8Array) {
  try {
    const session = openPdf(bytes)
    try {
      return await readPdfSummary(await session.ready)
    } finally { await session.close() }
  } catch (error) {
    throw pdfError(error)
  }
}
