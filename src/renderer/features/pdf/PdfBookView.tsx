import { forwardRef, useEffect, useRef, useState } from 'react'
import type { AnnotationRecord } from '../../../shared/ipc/contracts'
import type { PdfLocator } from '../../../shared/locator'
import { pdfError, readPdfSummary, type PdfError, type PdfSummary } from '../../../shared/pdf/inspection'
import { localizeMessage, useLocale, useTr } from '../../i18n'
import { PdfReaderView, type PdfReaderViewHandle, type PdfResumeMismatch, type PdfSearchHighlight } from './PdfReaderView'
import type { PdfDocumentLike } from './renderer'
import './pdf-view.css'

export interface PdfBookViewProps {
  readonly bookId?: string
  readonly contentHash?: string
  readonly bytes: Uint8Array
  readonly marks?: readonly AnnotationRecord[]
  readonly searchHighlight?: PdfSearchHighlight | null
  readonly initialLocator?: PdfLocator
  readonly onLocatorChange?: (locator: PdfLocator, percentage: number) => void
  readonly onResumeMismatch?: (mismatch: PdfResumeMismatch) => void
  readonly onPageChange?: (pageIndex: number, pageCount: number) => void
  readonly onDocumentReady?: (document: PdfDocumentLike<any> | null) => void
  readonly onSummaryLoaded?: (summary: PdfSummary) => void
  readonly onLoadError?: (error: PdfError) => void
}

/**
 * Lazily loads the local PDF.js engine and manages its dedicated worker lifecycle.
 * Keeps PDF.js out of the initial bookshelf and TXT/EPUB bundle.
 */
export const PdfBookView = forwardRef<PdfReaderViewHandle, PdfBookViewProps>(function PdfBookView({
  bookId,
  contentHash,
  bytes,
  marks,
  searchHighlight,
  initialLocator,
  onLocatorChange,
  onResumeMismatch,
  onPageChange,
  onDocumentReady,
  onSummaryLoaded,
  onLoadError,
}, ref) {
  const [document, setDocument] = useState<PdfDocumentLike<any> | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<PdfError | null>(null)

  const callbacksRef = useRef({ onDocumentReady, onSummaryLoaded, onLoadError })
  callbacksRef.current = { onDocumentReady, onSummaryLoaded, onLoadError }

  useEffect(() => {
    let active = true
    let closeSession: (() => Promise<void>) | null = null
    setDocument(null)
    callbacksRef.current.onDocumentReady?.(null)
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
        callbacksRef.current.onDocumentReady?.(doc)
        void readPdfSummary(doc).then(summary => {
          if (active) callbacksRef.current.onSummaryLoaded?.(summary)
        }).catch(() => undefined)
      } catch (error) {
        if (!active) return
        const mapped = pdfError(error)
        setLoadError(mapped)
        setLoading(false)
        callbacksRef.current.onDocumentReady?.(null)
        callbacksRef.current.onLoadError?.(mapped)
      }
    })()

    return () => {
      active = false
      const close = closeSession
      closeSession = null
      setDocument(null)
      callbacksRef.current.onDocumentReady?.(null)
      if (close) void close().catch(() => undefined)
    }
  }, [bytes])

  const locale = useLocale()
  const tr = useTr()
  if (loading) {
    return (
      <div className="pdf-reader">
        <div className="pdf-book-loading" role="status" aria-busy="true">{tr('正在加载 PDF 文档…', 'Loading PDF document…')}</div>
      </div>
    )
  }

  if (loadError || !document) {
    return (
      <div className="pdf-reader">
        <div className="pdf-viewport-empty" role="alert">
          {loadError?.message ? localizeMessage(loadError.message, locale) : tr('无法打开 PDF 文档。', 'Unable to open PDF document.')}
        </div>
      </div>
    )
  }

  return (
    <PdfReaderView
      ref={ref}
      bookId={bookId}
      contentHash={contentHash}
      document={document}
      marks={marks}
      searchHighlight={searchHighlight}
      initialLocator={initialLocator}
      onLocatorChange={onLocatorChange}
      onResumeMismatch={onResumeMismatch}
      onPageChange={onPageChange}
    />
  )
})
