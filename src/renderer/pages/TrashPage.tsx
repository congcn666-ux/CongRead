import { useEffect, useRef, useState } from 'react'
import type { TrashBook } from '../../shared/domain'
import type { PageResponse } from '../../shared/ipc'
import '../styles/trash.css'

const pageSize = 30
const deletedDate = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })

async function readPage(cursor: string | null) {
  const response = await window.congRead.library.trashPage({ cursor, pageSize }).catch(() => null)
  if (!response?.ok) throw new Error(response?.error.message ?? '无法读取回收站。')
  return response.value
}

export function TrashPage({ onBack, onRestored }: { onBack(): void; onRestored(): Promise<void> }) {
  const [page, setPage] = useState<PageResponse<TrashBook>>()
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState<{ message: string; retry: () => void }>()
  const [notice, setNotice] = useState('')
  const heading = useRef<HTMLHeadingElement>(null)
  const requestInProgress = useRef(true)

  useEffect(() => {
    let current = true
    void readPage(null).then(result => {
      if (current) setPage(result)
    }).catch((failure: Error) => {
      if (current) setError({ message: failure.message, retry: reload })
    }).finally(() => {
      if (current) {
        requestInProgress.current = false
        setBusy(false)
      }
    })
    return () => { current = false }
  }, [])

  async function run(action: () => Promise<void>, retry: () => void) {
    if (requestInProgress.current) return
    requestInProgress.current = true
    setBusy(true)
    setError(undefined)
    setNotice('')
    try {
      await action()
    } catch (failure) {
      setError({ message: failure instanceof Error ? failure.message : '暂时无法处理回收站请求。', retry })
    } finally {
      requestInProgress.current = false
      setBusy(false)
    }
  }

  function focusHeadingIfNeeded(button: HTMLButtonElement | null) {
    if (document.activeElement === button) heading.current?.focus({ preventScroll: true })
  }

  function reload() {
    void run(async () => { setPage(await readPage(null)) }, reload)
  }

  function loadMore(cursor: string, button: HTMLButtonElement | null) {
    const retry = () => loadMore(cursor, button)
    void run(async () => {
      const next = await readPage(cursor)
      if (next.nextCursor === null) focusHeadingIfNeeded(button)
      setPage(previous => ({ items: [...(previous?.items ?? []), ...next.items], nextCursor: next.nextCursor }))
    }, retry)
  }

  async function refreshAfterRestore(title: string) {
    const [trash, shelf] = await Promise.allSettled([readPage(null), onRestored()])
    if (trash.status === 'fulfilled') setPage(trash.value)
    if (trash.status === 'rejected' || shelf.status === 'rejected') {
      throw new Error('书籍已恢复，刷新失败。')
    }
    setNotice(`已恢复《${title}》。`)
  }

  function restore(book: TrashBook, button: HTMLButtonElement) {
    const retryRefresh = () => { void run(() => refreshAfterRestore(book.title), retryRefresh) }
    void run(async () => {
      const result = await window.congRead.library.restoreBook({ bookId: book.id, deletedAt: book.deletedAt }).catch(() => null)
      if (!result?.ok) {
        setError({ message: result?.error.message ?? '无法恢复这本书。', retry: reload })
        return
      }
      focusHeadingIfNeeded(button)
      setPage(previous => previous && { ...previous, items: previous.items.filter(item => item.id !== book.id) })
      await refreshAfterRestore(book.title)
    }, retryRefresh)
  }

  const nextCursor = page?.nextCursor
  return <main className="trash-page" onKeyDown={event => { if (event.key === 'Escape') onBack() }}>
    <div className="trash-content">
      <button type="button" className="toolbar-button trash-back" autoFocus onClick={onBack}>
        <span aria-hidden="true">← </span>返回书架
      </button>
      <h1 ref={heading} tabIndex={-1}>回收站</h1>
      {error && <p className="trash-feedback" role="alert">
        {error.message} <button type="button" className="secondary-button" onClick={event => {
          focusHeadingIfNeeded(event.currentTarget)
          error.retry()
        }}>重试</button>
      </p>}
      <p className="trash-status" role="status">{busy ? '正在处理回收站…' : notice}</p>
      {page && (page.items.length ? <ul className="trash-list">
        {page.items.map(book => <li key={book.id}>
          <div>
            <strong>{book.title}</strong>
            <small>{book.author && `${book.author} · `}删除于 <time dateTime={book.deletedAt}>
              {deletedDate.format(new Date(book.deletedAt))}
            </time></small>
          </div>
          <button type="button" className="secondary-button" aria-disabled={busy} aria-label={`恢复《${book.title}》`}
            onClick={event => restore(book, event.currentTarget)}>恢复</button>
        </li>)}
      </ul> : !busy && !error && <p className="trash-empty">回收站为空</p>)}
      {nextCursor && <button type="button" className="secondary-button" aria-disabled={busy}
        onClick={event => loadMore(nextCursor, event.currentTarget)}>加载更多</button>}
    </div>
  </main>
}
