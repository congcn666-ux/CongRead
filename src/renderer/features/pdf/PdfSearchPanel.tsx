import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import { pdfError } from '../../../shared/pdf/inspection'
import type { PdfDocumentLike } from './renderer'
import { searchPdfDocumentText, type PdfSearchHit, type PdfSearchResult } from './search'
import { indexPdfDocumentText, type PdfDocumentTextIndex } from './text-layer'

export interface PdfSearchPanelProps {
  readonly bookId: string
  readonly contentHash: string
  readonly document: PdfDocumentLike<any> | null
  readonly cachedIndex: PdfDocumentTextIndex | null
  readonly getPreservePages?: () => ReadonlySet<number>
  readonly onIndexReady: (index: PdfDocumentTextIndex) => void
  readonly onSelectHit: (hit: PdfSearchHit, query: string) => void
  readonly onClearHighlight?: () => void
  readonly canReturnOrigin?: boolean
  readonly onReturnOrigin?: () => void
  readonly onClose: () => void
}

export function PdfSearchPanel({
  bookId,
  contentHash,
  document,
  cachedIndex,
  getPreservePages,
  onIndexReady,
  onSelectHit,
  onClearHighlight,
  canReturnOrigin,
  onReturnOrigin,
  onClose,
}: PdfSearchPanelProps) {
  const [textIndex, setTextIndex] = useState<PdfDocumentTextIndex | null>(cachedIndex)
  const [indexing, setIndexing] = useState<boolean>(() => !cachedIndex && document !== null)
  const [progress, setProgress] = useState<{ completed: number; total: number } | null>(null)
  const [indexError, setIndexError] = useState<string | null>(null)
  const [retryToken, setRetryToken] = useState(0)

  const [value, setValue] = useState('')
  const [validationError, setValidationError] = useState<string | null>(null)
  const [result, setResult] = useState<PdfSearchResult | null>(null)
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null)

  const composingRef = useRef(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const listRef = useRef<HTMLOListElement>(null)
  const callbacksRef = useRef({ onIndexReady, onSelectHit, onClearHighlight, getPreservePages })
  callbacksRef.current = { onIndexReady, onSelectHit, onClearHighlight, getPreservePages }

  useEffect(() => {
    if (cachedIndex) {
      setTextIndex(cachedIndex)
      setIndexing(false)
      setIndexError(null)
      return
    }
    if (!document) {
      setIndexing(false)
      return
    }
    const controller = new AbortController()
    setIndexing(true)
    setIndexError(null)
    setProgress({ completed: 0, total: document.numPages })

    void indexPdfDocumentText(document, {
      signal: controller.signal,
      preservePages: callbacksRef.current.getPreservePages?.(),
      onProgress: (completed, total) => {
        if (!controller.signal.aborted) setProgress({ completed, total })
      },
    }).then((indexed) => {
      if (controller.signal.aborted) return
      setTextIndex(indexed)
      setIndexing(false)
      callbacksRef.current.onIndexReady(indexed)
    }).catch((error) => {
      if (controller.signal.aborted) return
      const mapped = pdfError(error)
      if (mapped.code === 'CANCELLED') return
      setIndexError(mapped.message)
      setIndexing(false)
    })

    return () => {
      controller.abort()
    }
  }, [bookId, contentHash, document, cachedIndex, retryToken])

  const scannedPdf = Boolean(textIndex?.isScanned)

  useLayoutEffect(() => {
    ;(scannedPdf ? closeRef.current : inputRef.current)?.focus({ preventScroll: true })
  }, [scannedPdf])

  useLayoutEffect(() => {
    const list = listRef.current
    if (!list) return
    const current = list.querySelector<HTMLButtonElement>('[aria-current="location"]')
    if (!current) {
      list.scrollTop = 0
      return
    }
    const row = current.getBoundingClientRect()
    const bounds = list.getBoundingClientRect()
    if (row.top < bounds.top || row.height > bounds.height) list.scrollTop += row.top - bounds.top
    else if (row.bottom > bounds.bottom) list.scrollTop += row.bottom - bounds.bottom
  }, [result, selectedIndex])

  const selectHit = (index: number, currentResult = result) => {
    if (!currentResult || currentResult.hits.length === 0) return
    const wrapped = ((index % currentResult.hits.length) + currentResult.hits.length) % currentResult.hits.length
    const hit = currentResult.hits[wrapped]!
    setSelectedIndex(wrapped)
    callbacksRef.current.onSelectHit(hit, currentResult.query)
  }

  const runSearch = (raw = value) => {
    const trimmed = raw.trim()
    if (!trimmed) {
      setValidationError('请输入要查找的关键词。')
      setResult(null)
      setSelectedIndex(null)
      callbacksRef.current.onClearHighlight?.()
      return
    }
    if (!textIndex || textIndex.isScanned) return
    setValidationError(null)
    const next = searchPdfDocumentText(textIndex, trimmed)
    setResult(next)
    if (next.hits.length > 0) {
      setSelectedIndex(0)
      callbacksRef.current.onSelectHit(next.hits[0]!, next.query)
    } else {
      setSelectedIndex(null)
      callbacksRef.current.onClearHighlight?.()
    }
  }

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault()
    runSearch()
  }

  const close = () => {
    callbacksRef.current.onClearHighlight?.()
    onClose()
  }

  let statusMessage = '输入搜索词，在本书正文中查找。'
  if (scannedPdf) {
    statusMessage = '此 PDF 为扫描件，没有文字层，无法搜索正文（不提供 OCR）。'
  } else if (indexError) {
    statusMessage = indexError
  } else if (!document && !textIndex) {
    statusMessage = '正在等待 PDF 文档加载…'
  } else if (indexing) {
    statusMessage = progress && progress.total > 0
      ? `正在提取 PDF 文字索引（${progress.completed} / ${progress.total} 页）…`
      : '正在提取 PDF 文字索引…'
  } else if (validationError) {
    statusMessage = validationError
  } else if (result) {
    if (result.total === 0) {
      statusMessage = '未找到匹配内容。'
    } else {
      const position = selectedIndex === null ? '尚未定位' : `当前第 ${selectedIndex + 1} 处`
      const truncatedNote = result.truncated ? `（仅显示前 ${result.hits.length} 项）` : ''
      statusMessage = `共 ${result.total} 处匹配，${position}。${truncatedNote}`
    }
  }

  const isError = Boolean(indexError || validationError)

  return (
    <aside
      className="book-search-panel"
      role="region"
      aria-label="书内搜索"
      id="book-search"
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !composingRef.current && !event.nativeEvent.isComposing && event.keyCode !== 229) {
          event.preventDefault()
          event.stopPropagation()
          close()
        }
      }}
    >
      <div className="book-search-heading">
        <h2>书内搜索</h2>
        <button ref={closeRef} className="toolbar-button" type="button" aria-label="关闭搜索" onClick={close}>
          ×
        </button>
      </div>
      {!scannedPdf && (
        <form className="book-search-form" onSubmit={handleSubmit}>
          <label htmlFor="book-search-input">搜索正文</label>
          <div className="book-search-input-row">
            <input
              ref={inputRef}
              id="book-search-input"
              type="text"
              value={value}
              autoComplete="off"
              spellCheck={false}
              disabled={!textIndex || indexing}
              aria-describedby="book-search-status"
              aria-invalid={Boolean(validationError)}
              onChange={(event) => {
                setValue(event.currentTarget.value)
                if (validationError) setValidationError(null)
              }}
              onCompositionStart={() => { composingRef.current = true }}
              onCompositionEnd={() => { composingRef.current = false }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  if (!composingRef.current && !event.nativeEvent.isComposing && event.keyCode !== 229) runSearch()
                }
              }}
            />
            <button type="submit" className="secondary-button" disabled={!textIndex || indexing}>
              查找
            </button>
          </div>
        </form>
      )}
      <p
        className={'book-search-status' + (isError ? ' book-search-error' : '')}
        role="status"
        aria-label="搜索状态"
        aria-atomic="true"
        id="book-search-status"
      >
        {statusMessage}
      </p>
      {indexError && (
        <button
          className="secondary-button book-search-retry"
          type="button"
          onClick={() => setRetryToken(token => token + 1)}
        >
          重新提取文字
        </button>
      )}
      {canReturnOrigin && onReturnOrigin && (
        <button className="secondary-button book-search-return" type="button" onClick={onReturnOrigin}>
          返回原位置
        </button>
      )}
      {!!result?.hits.length && (
        <>
          <div className="book-search-navigation">
            <button
              className="secondary-button"
              type="button"
              onClick={() => selectHit((selectedIndex ?? 0) - 1)}
            >
              上一项
            </button>
            <button
              className="secondary-button"
              type="button"
              onClick={() => selectHit((selectedIndex ?? -1) + 1)}
            >
              下一项
            </button>
          </div>
          <ol ref={listRef} className="book-search-snippets" aria-label="搜索结果">
            {result.hits.map((hit, idx) => (
              <li key={hit.id}>
                <button
                  className="book-search-hit"
                  type="button"
                  aria-current={selectedIndex === idx ? 'location' : undefined}
                  aria-label={`第${idx + 1}处匹配（第 ${hit.pageIndex + 1} 页）：${hit.snippet.before}${hit.snippet.match}${hit.snippet.after}`}
                  onClick={() => selectHit(idx)}
                >
                  <span className="book-search-number" aria-hidden="true">
                    {idx + 1}. 第 {hit.pageIndex + 1} 页
                  </span>{' '}
                  {hit.snippet.before}
                  <mark>{hit.snippet.match}</mark>
                  {hit.snippet.after}
                </button>
              </li>
            ))}
          </ol>
        </>
      )}
    </aside>
  )
}
