import { useCallback, useLayoutEffect, useRef, type RefCallback } from 'react'
import type { SearchHit } from '../../../shared/search/contracts'
import type { PublishSearchHighlights } from './search-highlight-ranges'
import { useBookSearch, type CaptureSearchNavigation } from './useBookSearch'

interface Props {
  bookId: string
  contentHash: string
  captureNavigation: CaptureSearchNavigation
  publishHighlights?: PublishSearchHighlights
  onClose(): void
}

export function BookSearchPanel(props: Props) {
  return <BookSearchSession key={props.bookId + ':' + props.contentHash} {...props} />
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

function BookSearchSession({ bookId, contentHash, captureNavigation, publishHighlights, onClose }: Props) {
  const search = useBookSearch(bookId, contentHash, captureNavigation, publishHighlights)
  const input = useRef<HTMLInputElement>(null), next = useRef<HTMLButtonElement>(null), list = useRef<HTMLOListElement>(null)
  const removedFocus = useRef(false)
  const trackControl = useCallback<RefCallback<HTMLButtonElement>>((node) => {
    if (node) return () => { if (document.activeElement === node) removedFocus.current = true }
  }, [])
  const trackNext = useCallback<RefCallback<HTMLButtonElement>>((node) => {
    next.current = node
    const onRemove = trackControl(node)
    return () => { onRemove?.(); next.current = null }
  }, [trackControl])
  useLayoutEffect(() => { input.current?.focus({ preventScroll: true }) }, [])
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
  const retry = state.kind === 'error' || state.kind === 'cancelled' || state.kind === 'unavailable'
  let message = '输入搜索词，在本书正文中查找。'
  if (state.kind === 'invalid' || state.kind === 'error' || state.kind === 'reopen') message = state.message
  else if (state.kind === 'loading') message = '正在搜索正文…'
  else if (state.kind === 'waiting') message = '等待输入完成…'
  else if (state.kind === 'composing') message = '正在输入，确认文字后搜索。'
  else if (state.kind === 'cancelled') message = '搜索已取消，可以重试。'
  else if (state.kind === 'unavailable') message = '当前正文索引暂不可用，请稍后重试。'
  else if (page && results) {
    const position = selected === null ? '尚未定位' : '当前第 ' + (selected + 1) + ' 处'
    message = page.total === 0 ? '未找到匹配内容。' : '共 ' + page.total + ' 处匹配，' + position +
      '。显示第 ' + (start + 1) + '–' + (start + page.items.length) + ' 项。'
    if (results.busy) message += '正在定位…'
    else if (results.message) message += results.message
  }

  return <aside className="book-search-panel" role="region" aria-label="书内搜索" id="book-search"
    onKeyDown={(event) => {
      if (event.key === 'Escape' && !search.isComposing() && !event.nativeEvent.isComposing && event.keyCode !== 229) {
        event.preventDefault(); event.stopPropagation(); close()
      }
    }}>
    <div className="book-search-heading"><h2>书内搜索</h2>
      <button className="toolbar-button" type="button" aria-label="关闭搜索" onClick={close}>×</button>
    </div>
    <form className="book-search-form" onSubmit={(event) => { event.preventDefault(); void search.submit() }}>
      <label htmlFor="book-search-input">搜索正文</label>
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
        <button type="submit" className="secondary-button">查找</button>
      </div>
    </form>
    <p className={'book-search-status' + (state.kind === 'error' || state.kind === 'invalid' || state.kind === 'reopen' ? ' book-search-error' : '')}
      role="status" aria-label="搜索状态" aria-atomic="true" id="book-search-status">{message}</p>
    {retry && <button className="secondary-button book-search-retry" type="button" onClick={() => {
      input.current?.focus({ preventScroll: true }); void search.submit()
    }}>重新搜索</button>}
    {!!page?.items.length && <>
      <div className="book-search-navigation">
        <button ref={trackControl} className="secondary-button" type="button" onClick={() => void search.navigate('previous')}>上一项</button>
        <button ref={trackNext} className="secondary-button" type="button" onClick={() => void search.navigate('next')}>下一项</button>
      </div>
      <ol ref={list} className="book-search-snippets" aria-label="搜索结果" aria-busy={results?.busy ?? false} start={start + 1}>
        {page.items.map((item, local) => {
          const ordinal = start + local, snippet = preview(item.snippet)
          return <li key={item.id}><button ref={trackControl} className="book-search-hit" type="button"
            aria-current={selected === ordinal ? 'location' : undefined}
            aria-label={'第' + (ordinal + 1) + '处匹配：' + snippet.before + snippet.match + snippet.after}
            onClick={() => void search.navigate({ index: ordinal, hitId: item.id })}>
            <span className="book-search-number" aria-hidden="true">{ordinal + 1}.</span>{' '}
            {snippet.before}<mark>{snippet.match}</mark>{snippet.after}
          </button></li>
        })}
      </ol>
    </>}
  </aside>
}
