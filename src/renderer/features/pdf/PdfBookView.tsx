import { forwardRef, useEffect, useRef, useState } from 'react'
import type { PdfLocator } from '../../../shared/locator'
import { pdfError, readPdfSummary, type PdfError, type PdfSummary } from '../../../shared/pdf/inspection'
import { PdfReaderView, type PdfReaderViewHandle } from './PdfReaderView'
import type { PdfDocumentLike } from './renderer'
import './pdf-view.css'

export interface PdfBookViewProps {
  readonly bytes: Uint8Array
  readonly initialLocator?: PdfLocator
  readonly onLocatorChange?: (locator: PdfLocator, percentage: number) => void
  readonly onSummaryLoaded?: (summary: PdfSummary) => void
  readonly onLoadError?: (error: PdfError) => void
}

/**
 * Lazily loads the local PDF.js engine and manages its dedicated worker lifecycle.
 * Keeps PDF.js out of the initial bookshelf and TXT/EPUB bundle.
 */
export const PdfBookView = forwardRef<PdfReaderViewHandle, PdfBookViewProps>(function PdfBookView({
  bytes,
  initialLocator,
  onLocatorChange,
  onSummaryLoaded,
  onLoadError,
}, ref) {
  const [document, setDocument] = useState<PdfDocumentLike<any> | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<PdfError | null>(null)

  const callbacksRef = useRef({ onSummaryLoaded, onLoadError })
  callbacksRef.current = { onSummaryLoaded, onLoadError }

  useEffect(() => {
    let active = true
    let closeSession: (() => Promise<void>) | null = null
    setDocument(null)
    setLoadError(null)
    setLoading(true)

    void (async () => {
      try {
        const engine = await import('./engine')
        if (!active) return
        const session = engine.openPdf(bytes)
        closeSession = () => session.close()
        const doc = await session.ready
        if (!active) {
          await session.close()
          return
        }
        setDocument(doc)
        setLoading(false)
        void readPdfSummary(doc).then(summary => {
          if (active) callbacksRef.current.onSummaryLoaded?.(summary)
        }).catch(() => undefined)
      } catch (error) {
        if (!active) return
        const mapped = pdfError(error)
        setLoadError(mapped)
        setLoading(false)
        callbacksRef.current.onLoadError?.(mapped)
      }
    })()

    return () => {
      active = false
      const close = closeSession
      closeSession = null
      setDocument(null)
      if (close) void close().catch(() => undefined)
    }
  }, [bytes])

  if (loading) {
    return (
      <div className="pdf-reader">
        <div className="pdf-book-loading" role="status" aria-busy="true">正在加载 PDF 文档…</div>
      </div>
    )
  }

  if (loadError || !document) {
    return (
      <div className="pdf-reader">
        <div className="pdf-viewport-empty" role="alert">
          {loadError?.message ?? '无法打开 PDF 文档。'}
        </div>
      </div>
    )
  }

  return (
    <PdfReaderView
      ref={ref}
      document={document}
      initialLocator={initialLocator}
      onLocatorChange={onLocatorChange}
    />
  )
})
