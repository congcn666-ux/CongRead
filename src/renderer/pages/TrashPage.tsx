import { useRef, useState, useEffect } from 'react'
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
  const [confirming, setConfirming] = useState<TrashBook | null>(null)
  const [purging, setPurging] = useState(false)
  const [confirmError, setConfirmError] = useState('')
  const heading = useRef<HTMLHeadingElement>(null)
  const confirmDialog = useRef<HTMLDialogElement>(null)
  const confirmTrigger = useRef<HTMLButtonElement | null>(null)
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

  function openConfirm(book: TrashBook, button: HTMLButtonElement) {
    if (requestInProgress.current) return
    confirmTrigger.current = button
    setConfirming(book)
    setConfirmError('')
    confirmDialog.current?.showModal()
  }

  function closeConfirm(restoreFocus: boolean) {
    confirmDialog.current?.close()
    setConfirming(null)
    setConfirmError('')
    if (restoreFocus) confirmTrigger.current?.focus({ preventScroll: true })
    confirmTrigger.current = null
  }

  async function refreshAfterPurge(title: string) {
    try {
      setPage(await readPage(null))
    } catch {
      throw new Error('书籍已彻底删除，刷新失败。')
    }
    setNotice(`已彻底删除《${title}》，你的原始文件不受影响。`)
  }

  async function confirmPurge() {
    if (!confirming || requestInProgress.current) return
    const target = confirming
    requestInProgress.current = true
    setBusy(true)
    setPurging(true)
    setConfirmError('')
    setError(undefined)
    setNotice('')
    let purged = false
    try {
      const result = await window.congRead.library.purgeBook({
        bookId: target.id,
        deletedAt: target.deletedAt,
        confirmed: true,
      }).catch(() => null)
      if (!result?.ok) {
        setConfirmError(result?.error.message ?? '无法彻底删除这本书，请稍后重试。')
        return
      }
      purged = true
      closeConfirm(false)
      heading.current?.focus({ preventScroll: true })
      setPage(previous => previous && { ...previous, items: previous.items.filter(item => item.id !== target.id) })
      await refreshAfterPurge(target.title)
    } catch (failure) {
      if (purged) {
        const retryRefresh = () => { void run(() => refreshAfterPurge(target.title), retryRefresh) }
        setError({ message: failure instanceof Error ? failure.message : '书籍已彻底删除，刷新失败。', retry: retryRefresh })
      } else {
        setConfirmError('无法彻底删除这本书，请稍后重试。')
      }
    } finally {
      requestInProgress.current = false
      setPurging(false)
      setBusy(false)
    }
  }

  const nextCursor = page?.nextCursor
  return <main className="trash-page" onKeyDown={event => {
    if (event.key === 'Escape' && !confirmDialog.current?.open) onBack()
  }}>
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
          <div className="trash-actions">
            <button type="button" className="secondary-button" aria-disabled={busy} aria-label={`恢复《${book.title}》`}
              onClick={event => restore(book, event.currentTarget)}>恢复</button>
            <button type="button" className="secondary-button trash-danger" aria-disabled={busy} aria-label={`彻底删除《${book.title}》`}
              onClick={event => openConfirm(book, event.currentTarget)}>彻底删除</button>
          </div>
        </li>)}
      </ul> : !busy && !error && <p className="trash-empty">回收站为空</p>)}
      {nextCursor && <button type="button" className="secondary-button" aria-disabled={busy}
        onClick={event => loadMore(nextCursor, event.currentTarget)}>加载更多</button>}
    </div>
    <dialog ref={confirmDialog} className="trash-confirm" aria-labelledby="trash-purge-title" aria-describedby="trash-purge-note"
      onKeyDown={event => event.stopPropagation()}
      onCancel={event => {
        event.preventDefault()
        if (!purging) closeConfirm(true)
      }}>
      <h2 id="trash-purge-title">{confirming ? `彻底删除《${confirming.title}》？` : ''}</h2>
      <p id="trash-purge-note">将永久删除应用内副本、阅读进度、书签和笔记，无法恢复。不会删除你的原始文件。</p>
      {confirmError && <p role="alert">{confirmError}</p>}
      <div className="theme-dialog-actions">
        <button type="button" className="secondary-button" disabled={purging} onClick={() => closeConfirm(true)}>取消</button>
        <button type="button" className="primary-button" disabled={purging} onClick={() => void confirmPurge()}>
          {purging ? '删除中…' : '确认彻底删除'}
        </button>
      </div>
    </dialog>
  </main>
}
