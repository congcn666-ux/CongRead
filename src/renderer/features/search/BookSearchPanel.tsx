import { useLayoutEffect, useRef } from 'react'
import { SEARCH_PREVIEW_SIZE, useBookSearch } from './useBookSearch'

interface Props { bookId: string; onClose(): void }

export function BookSearchPanel(props: Props) {
  return <BookSearchSession key={props.bookId} {...props} />
}

function BookSearchSession({ bookId, onClose }: Props) {
  const search = useBookSearch(bookId)
  const input = useRef<HTMLInputElement>(null)
  useLayoutEffect(() => { input.current?.focus({ preventScroll: true }) }, [])
  const { state } = search
  const page = state.kind === 'page' ? state.page : null
  const items = page?.state !== 'unavailable' ? page?.items.slice(0, SEARCH_PREVIEW_SIZE) ?? [] : []
  const message = state.kind === 'invalid' || state.kind === 'error' ? state.message
    : state.kind === 'loading' ? '正在搜索正文…'
    : state.kind === 'waiting' ? '等待输入完成…'
    : state.kind === 'composing' ? '正在输入，确认文字后搜索。'
    : state.kind === 'cancelled' ? '搜索已取消，可以重试。'
    : page?.state === 'unavailable' ? '当前正文索引暂不可用，请稍后重试。'
    : page?.total === 0 ? '未找到匹配内容。'
    : page ? `共 ${page.total} 处匹配；当前仅显示前 ${items.length} 项。`
    : '输入搜索词，在本书正文中查找。'
  const retry = state.kind === 'error' || state.kind === 'cancelled' || page?.state === 'unavailable'
  return <aside className="book-search-panel" role="region" aria-label="书内搜索" id="book-search"
    onKeyDown={(event) => {
      if (event.key === 'Escape' && !search.isComposing() && !event.nativeEvent.isComposing && event.keyCode !== 229) {
        event.preventDefault(); event.stopPropagation(); onClose()
      }
    }}>
    <div className="book-search-heading"><h2>书内搜索</h2>
      <button className="toolbar-button" type="button" aria-label="关闭搜索" onClick={onClose}>×</button>
    </div>
    <form className="book-search-form" onSubmit={(event) => { event.preventDefault(); search.submit() }}>
      <label htmlFor="book-search-input">搜索正文</label>
      <div className="book-search-input-row">
        <input ref={input} id="book-search-input" type="text" value={search.value} autoComplete="off" spellCheck={false}
          aria-describedby="book-search-status" aria-invalid={state.kind === 'invalid'}
          onChange={(event) => search.change(event.currentTarget.value)}
          onCompositionStart={search.startComposition} onCompositionEnd={(event) => search.endComposition(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              if (!search.isComposing() && !event.nativeEvent.isComposing && event.keyCode !== 229) search.submit()
            }
          }} />
        <button type="submit" className="secondary-button">查找</button>
      </div>
    </form>
    <p className={`book-search-status${state.kind === 'error' || state.kind === 'invalid' ? ' book-search-error' : ''}`}
      role="status" aria-label="搜索状态" aria-atomic="true" id="book-search-status">{message}</p>
    {retry && <button className="secondary-button book-search-retry" type="button" onClick={() => {
      input.current?.focus({ preventScroll: true }); search.retry()
    }}>重新搜索</button>}
    {items.length > 0 && <ol className="book-search-snippets" aria-label="搜索片段">
      {items.map((item) => <li key={item.id}>
        {item.snippet.text.slice(0, item.snippet.highlight.start)}<mark>{item.snippet.text.slice(item.snippet.highlight.start, item.snippet.highlight.end)}</mark>{item.snippet.text.slice(item.snippet.highlight.end)}
      </li>)}
    </ol>}
  </aside>
}
