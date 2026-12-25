import { useCallback, useLayoutEffect, useRef, type RefCallback } from 'react'
import type { BookFormat } from '../../../shared/domain'
import type { SearchHit } from '../../../shared/search/contracts'
import { localizeMessage, useLocale, useTr } from '../../i18n'
import type { PublishSearchHighlights } from './search-highlight-ranges'
import { useBookSearch, type CaptureSearchNavigation } from './useBookSearch'

export interface PdfTextLayerDetection {
  readonly bookId: string
  readonly contentHash: string
  readonly format: 'pdf'
  readonly textLayer: 'present' | 'absent'
}

interface Props {
  bookId: string
  contentHash: string
  format: BookFormat
  pdfTextLayer?: PdfTextLayerDetection
  captureNavigation: CaptureSearchNavigation
  publishHighlights?: PublishSearchHighlights
  canReturnOrigin?: boolean
  onReturnOrigin?: () => void
  onClose(): void
}

export function BookSearchPanel(props: Props) {
  const { bookId, contentHash, format, pdfTextLayer } = props
  const scannedPdf = format === 'pdf' && pdfTextLayer?.format === 'pdf' && pdfTextLayer.textLayer === 'absent' &&
    pdfTextLayer.bookId === bookId && pdfTextLayer.contentHash === contentHash
  return <BookSearchSession key={JSON.stringify([bookId, contentHash, format, scannedPdf])} {...props} scannedPdf={scannedPdf} />
}

// Keep the whole match and bounded context visible in the narrow panel.
function preview({ text, highlight: { start, end } }: SearchHit['snippet']) {
  let from = Math.max(0, start - 24), to = Math.min(text.length, end + 80)
  const lowSurrogate = (index: number) => text.charCodeAt(index) >= 0xdc00 && text.charCodeAt(index) <= 0xdfff
  if (from > 0 && lowSurrogate(from)) ++from
  if (to < text.length && lowSurrogate(to)) --to
  return { before: (from ? '…' : '') + text.slice(from, start), match: text.slice(start, end),
    after: text.slice(end, to) + (to < text.length ? '…' : '') }
}

function BookSearchSession({ bookId, contentHash, captureNavigation, publishHighlights, canReturnOrigin, onReturnOrigin, onClose, scannedPdf }: Props & { scannedPdf: boolean }) {
  const locale = useLocale()
  const tr = useTr()
  const indexMessages = locale === 'en'
    ? {
        checking: 'Checking search index status…',
        queued: 'Text indexing is queued. Try searching again shortly.',
        indexing: 'Building text index. Try searching again shortly.',
        unindexed: 'Text index has not been built yet. Try searching again shortly.',
        stale: 'Text index is outdated. Try searching again shortly.',
        failed: 'Text indexing failed. Try searching again.',
        ready: 'Text index is ready. Search again.',
        unsupported: 'In-book text search is not supported for this book.',
        unknown: 'Unable to confirm index status right now. Try searching again shortly.',
      }
    : {
        checking: '正在确认正文索引状态…',
        queued: '正文索引正在排队，请稍后重新搜索。',
        indexing: '正在建立正文索引，请稍后重新搜索。',
        unindexed: '正文索引尚未建立，请稍后重新搜索。',
        stale: '正文索引已过期，请稍后重新搜索。',
        failed: '正文索引失败，请重新搜索。',
        ready: '正文索引已就绪，请重新搜索。',
        unsupported: '当前书籍不支持正文搜索。',
        unknown: '暂时无法确认正文索引状态，请稍后重新搜索。',
      }
  const search = useBookSearch(bookId, contentHash, captureNavigation, publishHighlights)
  const input = useRef<HTMLInputElement>(null), next = useRef<HTMLButtonElement>(null), list = useRef<HTMLOListElement>(null)
  const closeButton = useRef<HTMLButtonElement>(null)
  const removedFocus = useRef(false)
  const trackControl = useCallback<RefCallback<HTMLButtonElement>>((node) => {
    if (node) return () => { if (document.activeElement === node) removedFocus.current = true }
  }, [])
  const trackNext = useCallback<RefCallback<HTMLButtonElement>>((node) => {
    next.current = node
    const onRemove = trackControl(node)
    return () => { onRemove?.(); next.current = null }
  }, [trackControl])
  useLayoutEffect(() => { (scannedPdf ? closeButton.current : input.current)?.focus({ preventScroll: true }) }, [scannedPdf])
  const { state } = search
  const results = state.kind === 'page' ? state : null
  const page = results?.page, start = page?.navigation.startIndex ?? 0
  const selected = results?.selected ?? null
  useLayoutEffect(() => {
    const current = list.current?.querySelector<HTMLButtonElement>('[aria-current="location"]')
    if (removedFocus.current) {
      removedFocus.current = false
      if (document.activeElement === document.body) (current ?? next.current ?? input.current)?.focus({ preventScroll: true })
    }
    if (!list.current) return
    if (!current) { list.current.scrollTop = 0; return }
    const row = current.getBoundingClientRect(), bounds = list.current.getBoundingClientRect()
    if (row.top < bounds.top || row.height > bounds.height) list.current.scrollTop += row.top - bounds.top
    else if (row.bottom > bounds.bottom) list.current.scrollTop += row.bottom - bounds.bottom
  }, [page, selected])

  const close = () => { search.closeSession(); onClose() }
  const retry = state.kind === 'error' || state.kind === 'cancelled' ||
    (state.kind === 'index' && state.status !== 'checking' && state.status !== 'unsupported')
  const error = state.kind === 'error' || state.kind === 'invalid' || state.kind === 'reopen' ||
    (state.kind === 'index' && state.status === 'failed')
  let message = tr('输入搜索词，在本书正文中查找。', 'Enter text to search inside this book.')
  if (scannedPdf) message = tr('此 PDF 为扫描件，没有文字层，无法搜索正文。', 'This PDF is scanned and has no text layer to search.')
  else if (state.kind === 'invalid' || state.kind === 'error' || state.kind === 'reopen') message = localizeMessage(state.message, locale)
  else if (state.kind === 'loading') message = tr('正在搜索正文…', 'Searching book…')
  else if (state.kind === 'waiting') message = tr('等待输入完成…', 'Waiting for input…')
  else if (state.kind === 'composing') message = tr('正在输入，确认文字后搜索。', 'Confirm composition to search.')
  else if (state.kind === 'cancelled') message = tr('搜索已取消，可以重试。', 'Search cancelled. You can retry.')
  else if (state.kind === 'index') message = indexMessages[state.status]
  else if (page && results) {
    if (locale === 'en') {
      const position = selected === null ? 'not located yet' : `match ${selected + 1}`
      message = page.total === 0
        ? 'No matches found.'
        : `${page.total} matches (${position}). Showing ${start + 1}–${start + page.items.length}.`
      if (results.busy) message += ' Locating…'
      else if (results.message) message += ' ' + localizeMessage(results.message, locale)
    } else {
      const position = selected === null ? '尚未定位' : '当前第 ' + (selected + 1) + ' 处'
      message = page.total === 0 ? '未找到匹配内容。' : '共 ' + page.total + ' 处匹配，' + position +
        '。显示第 ' + (start + 1) + '–' + (start + page.items.length) + ' 项。'
      if (results.busy) message += '正在定位…'
      else if (results.message) message += results.message
    }
  }

  return <aside className="book-search-panel" role="region" aria-label={tr('书内搜索', 'Search in book')} id="book-search"
    onKeyDown={(event) => {
      if (event.key === 'Escape' && !search.isComposing() && !event.nativeEvent.isComposing && event.keyCode !== 229) {
        event.preventDefault(); event.stopPropagation(); close()
      }
    }}>
    <div className="book-search-heading"><h2>{tr('书内搜索', 'Search in Book')}</h2>
      <button ref={closeButton} className="toolbar-button" type="button" aria-label={tr('关闭搜索', 'Close search')} onClick={close}>×</button>
    </div>
    {!scannedPdf && <form className="book-search-form" onSubmit={(event) => { event.preventDefault(); void search.submit() }}>
      <label htmlFor="book-search-input">{tr('搜索正文', 'Find in text')}</label>
      <div className="book-search-input-row">
        <input ref={input} id="book-search-input" type="text" value={search.value} autoComplete="off" spellCheck={false}
          aria-describedby="book-search-status" aria-invalid={state.kind === 'invalid'}
          onChange={(event) => search.change(event.currentTarget.value)}
          onCompositionStart={search.startComposition} onCompositionEnd={(event) => search.endComposition(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              if (!search.isComposing() && !event.nativeEvent.isComposing && event.keyCode !== 229) void search.submit()
            }
          }} />
        <button type="submit" className="secondary-button">{tr('查找', 'Find')}</button>
      </div>
    </form>}
    <p className={'book-search-status' + (error ? ' book-search-error' : '')}
      role="status" aria-label={tr('搜索状态', 'Search status')} aria-atomic="true" id="book-search-status">{message}</p>
    {retry && <button className="secondary-button book-search-retry" type="button" onClick={() => {
      input.current?.focus({ preventScroll: true }); void search.submit()
    }}>{tr('重新搜索', 'Search again')}</button>}
    {canReturnOrigin && onReturnOrigin && <button className="secondary-button book-search-return" type="button"
      onClick={onReturnOrigin}>{tr('返回原位置', 'Return to previous position')}</button>}
    {!!page?.items.length && <>
      <div className="book-search-navigation">
        <button ref={trackControl} className="secondary-button" type="button" onClick={() => void search.navigate('previous')}>
          {tr('上一项', 'Previous')}
        </button>
        <button ref={trackNext} className="secondary-button" type="button" onClick={() => void search.navigate('next')}>
          {tr('下一项', 'Next')}
        </button>
      </div>
      <ol ref={list} className="book-search-snippets" aria-label={tr('搜索结果', 'Search results')} aria-busy={results?.busy ?? false} start={start + 1}>
        {page.items.map((item, local) => {
          const ordinal = start + local, snippet = preview(item.snippet)
          return <li key={item.id}><button ref={trackControl} className="book-search-hit" type="button"
            aria-current={selected === ordinal ? 'location' : undefined}
            aria-label={locale === 'en'
              ? `Match ${ordinal + 1}: ${snippet.before}${snippet.match}${snippet.after}`
              : '第' + (ordinal + 1) + '处匹配：' + snippet.before + snippet.match + snippet.after}
            onClick={() => void search.navigate({ index: ordinal, hitId: item.id })}>
            <span className="book-search-number" aria-hidden="true">{ordinal + 1}.</span>{' '}
            {snippet.before}<mark>{snippet.match}</mark>{snippet.after}
          </button></li>
        })}
      </ol>
    </>}
  </aside>
}
