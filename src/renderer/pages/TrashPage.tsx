import { useEffect, useMemo, useRef, useState } from 'react'
import type { TaskState, TrashBook } from '../../shared/domain'
import type { EmptyTrashStatus, PageResponse } from '../../shared/ipc'
import { localizeMessage, useLocale, useTr, type ResolvedLocale } from '../i18n'
import '../styles/trash.css'

const pageSize = 30
const activeTaskStates = new Set<TaskState>(['queued', 'running', 'cancelling'])

type ConfirmTarget =
  | { kind: 'single'; book: TrashBook }
  | { kind: 'empty' }

async function readPage(cursor: string | null, locale: ResolvedLocale) {
  const response = await window.congRead.library.trashPage({ cursor, pageSize }).catch(() => null)
  if (!response?.ok) {
    throw new Error(response
      ? localizeMessage(response.error.message, locale)
      : (locale === 'en' ? 'Unable to load Trash.' : '无法读取回收站。'))
  }
  return response.value
}

export function TrashPage({ onBack, onRestored }: { onBack(): void; onRestored(): Promise<void> }) {
  const locale = useLocale()
  const tr = useTr()
  const deletedDate = useMemo(
    () => new Intl.DateTimeFormat(locale === 'en' ? 'en-US' : 'zh-CN', { dateStyle: 'medium', timeStyle: 'short' }),
    [locale],
  )
  const [page, setPage] = useState<PageResponse<TrashBook>>()
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState<{ message: string; retry: () => void }>()
  const [notice, setNotice] = useState('')
  const [confirming, setConfirming] = useState<ConfirmTarget | null>(null)
  const [purging, setPurging] = useState(false)
  const [confirmError, setConfirmError] = useState('')
  const [emptyTask, setEmptyTask] = useState<EmptyTrashStatus | null>(null)
  const [cancellingEmpty, setCancellingEmpty] = useState(false)
  const heading = useRef<HTMLHeadingElement>(null)
  const confirmDialog = useRef<HTMLDialogElement>(null)
  const confirmTrigger = useRef<HTMLButtonElement | null>(null)
  const requestInProgress = useRef(true)
  const mounted = useRef(true)

  const emptyActive = emptyTask !== null && activeTaskStates.has(emptyTask.state)
  const controlsBusy = busy || emptyActive

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  useEffect(() => {
    let current = true
    void readPage(null, locale).then(result => {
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

  useEffect(() => {
    if (!emptyTask || !activeTaskStates.has(emptyTask.state)) return
    const { taskId } = emptyTask
    let active = true
    let polling = false
    let pendingRefresh = false

    const finishRefresh = async (status: EmptyTrashStatus) => {
      try {
        const refreshed = await readPage(null, locale)
        if (!mounted.current) return
        setPage(refreshed)
        if (status.failed === 0 && status.cancelled === 0) {
          setNotice(locale === 'en'
            ? `Trash emptied. Permanently deleted ${status.succeeded} books; your original files were not affected.`
            : `已清空回收站，共彻底删除 ${status.succeeded} 本，你的原始文件不受影响。`)
        } else {
          setNotice(locale === 'en'
            ? `Empty Trash finished: ${status.succeeded} deleted, ${status.failed} failed${status.cancelled > 0 ? `, ${status.cancelled} cancelled` : ''}.`
            : `清空回收站已结束：成功 ${status.succeeded} 本，失败 ${status.failed} 本${status.cancelled > 0 ? `，取消 ${status.cancelled} 本` : ''}。`)
        }
      } catch {
        if (!mounted.current) return
        setError({ message: tr('清空回收站已结束，刷新列表失败。', 'Empty Trash finished, but refreshing the list failed.'), retry: reload })
      }
    }

    const syncStatus = async () => {
      if (!active) return
      if (polling) { pendingRefresh = true; return }
      polling = true
      try {
        const response = await window.congRead.library.emptyTrashStatus({ taskId }).catch(() => null)
        if (!active || !response?.ok) return
        if (!activeTaskStates.has(response.value.state)) {
          active = false
          setCancellingEmpty(false)
          await finishRefresh(response.value)
          if (mounted.current) setEmptyTask(response.value)
          return
        }
        setEmptyTask(response.value)
      } finally {
        polling = false
        if (pendingRefresh && active) {
          pendingRefresh = false
          void syncStatus()
        }
      }
    }

    const unsubscribe = window.congRead.tasks?.subscribe(snapshots => {
      if (snapshots.some(snapshot => snapshot.id === taskId)) void syncStatus()
    })
    void syncStatus()
    return () => {
      active = false
      unsubscribe?.()
    }
  }, [emptyTask?.taskId, emptyTask && activeTaskStates.has(emptyTask.state)])

  async function run(action: () => Promise<void>, retry: () => void) {
    if (requestInProgress.current || emptyActive) return
    requestInProgress.current = true
    setBusy(true)
    setError(undefined)
    setNotice('')
    try {
      await action()
    } catch (failure) {
      setError({ message: failure instanceof Error ? failure.message : tr('暂时无法处理回收站请求。', 'Unable to process Trash request.'), retry })
    } finally {
      requestInProgress.current = false
      setBusy(false)
    }
  }

  function focusHeadingIfNeeded(button: HTMLButtonElement | null) {
    if (document.activeElement === button) heading.current?.focus({ preventScroll: true })
  }

  function reload() {
    void run(async () => { setPage(await readPage(null, locale)) }, reload)
  }

  function loadMore(cursor: string, button: HTMLButtonElement | null) {
    const retry = () => loadMore(cursor, button)
    void run(async () => {
      const next = await readPage(cursor, locale)
      if (next.nextCursor === null) focusHeadingIfNeeded(button)
      setPage(previous => ({ items: [...(previous?.items ?? []), ...next.items], nextCursor: next.nextCursor }))
    }, retry)
  }

  async function refreshAfterRestore(title: string) {
    const [trash, shelf] = await Promise.allSettled([readPage(null, locale), onRestored()])
    if (trash.status === 'fulfilled') setPage(trash.value)
    if (trash.status === 'rejected' || shelf.status === 'rejected') {
      throw new Error(tr('书籍已恢复，刷新失败。', 'Book restored, but refresh failed.'))
    }
    setNotice(locale === 'en' ? `Restored "${title}".` : `已恢复《${title}》。`)
  }

  function restore(book: TrashBook, button: HTMLButtonElement) {
    const retryRefresh = () => { void run(() => refreshAfterRestore(book.title), retryRefresh) }
    void run(async () => {
      const result = await window.congRead.library.restoreBook({ bookId: book.id, deletedAt: book.deletedAt }).catch(() => null)
      if (!result?.ok) {
        setError({ message: result ? localizeMessage(result.error.message, locale) : tr('无法恢复这本书。', 'Unable to restore this book.'), retry: reload })
        return
      }
      focusHeadingIfNeeded(button)
      setPage(previous => previous && { ...previous, items: previous.items.filter(item => item.id !== book.id) })
      await refreshAfterRestore(book.title)
    }, retryRefresh)
  }

  function openConfirm(target: ConfirmTarget, button: HTMLButtonElement) {
    if (requestInProgress.current || emptyActive) return
    confirmTrigger.current = button
    setConfirming(target)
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
      setPage(await readPage(null, locale))
    } catch {
      throw new Error(tr('书籍已彻底删除，刷新失败。', 'Book permanently deleted, but refresh failed.'))
    }
    setNotice(locale === 'en'
      ? `Permanently deleted "${title}". Your original file was not affected.`
      : `已彻底删除《${title}》，你的原始文件不受影响。`)
  }

  async function confirmAction() {
    if (!confirming || requestInProgress.current || emptyActive) return
    const target = confirming
    requestInProgress.current = true
    setBusy(true)
    setPurging(true)
    setConfirmError('')
    setError(undefined)
    setNotice('')
    let purgedSingle = false
    try {
      if (target.kind === 'empty') {
        const result = await window.congRead.library.emptyTrash({ confirmed: true }).catch(() => null)
        if (!result?.ok) {
          setConfirmError(result ? localizeMessage(result.error.message, locale) : tr('无法清空回收站，请稍后重试。', 'Unable to empty Trash. Please try again later.'))
          return
        }
        closeConfirm(false)
        heading.current?.focus({ preventScroll: true })
        setCancellingEmpty(false)
        setEmptyTask(result.value)
        if (!activeTaskStates.has(result.value.state)) {
          setPage(await readPage(null, locale))
          setNotice(result.value.failed === 0 && result.value.cancelled === 0
            ? (locale === 'en'
              ? `Trash emptied. Permanently deleted ${result.value.succeeded} books; your original files were not affected.`
              : `已清空回收站，共彻底删除 ${result.value.succeeded} 本，你的原始文件不受影响。`)
            : (locale === 'en'
              ? `Empty Trash finished: ${result.value.succeeded} deleted, ${result.value.failed} failed${result.value.cancelled > 0 ? `, ${result.value.cancelled} cancelled` : ''}.`
              : `清空回收站已结束：成功 ${result.value.succeeded} 本，失败 ${result.value.failed} 本${result.value.cancelled > 0 ? `，取消 ${result.value.cancelled} 本` : ''}。`))
        }
        return
      }

      const result = await window.congRead.library.purgeBook({
        bookId: target.book.id,
        deletedAt: target.book.deletedAt,
        confirmed: true,
      }).catch(() => null)
      if (!result?.ok) {
        setConfirmError(result ? localizeMessage(result.error.message, locale) : tr('无法彻底删除这本书，请稍后重试。', 'Unable to permanently delete this book. Please try again later.'))
        return
      }
      purgedSingle = true
      closeConfirm(false)
      heading.current?.focus({ preventScroll: true })
      setPage(previous => previous && { ...previous, items: previous.items.filter(item => item.id !== target.book.id) })
      await refreshAfterPurge(target.book.title)
    } catch (failure) {
      if (purgedSingle && target.kind === 'single') {
        const retryRefresh = () => { void run(() => refreshAfterPurge(target.book.title), retryRefresh) }
        setError({ message: failure instanceof Error ? failure.message : tr('书籍已彻底删除，刷新失败。', 'Book permanently deleted, but refresh failed.'), retry: retryRefresh })
      } else {
        setConfirmError(target.kind === 'empty'
          ? tr('无法清空回收站，请稍后重试。', 'Unable to empty Trash. Please try again later.')
          : tr('无法彻底删除这本书，请稍后重试。', 'Unable to permanently delete this book. Please try again later.'))
      }
    } finally {
      requestInProgress.current = false
      setPurging(false)
      setBusy(false)
    }
  }

  async function cancelEmptyTask() {
    if (!emptyTask || !emptyActive || cancellingEmpty) return
    setCancellingEmpty(true)
    const response = await window.congRead.tasks.cancel({ taskId: emptyTask.taskId }).catch(() => null)
    if (!response?.ok) setCancellingEmpty(false)
  }

  const nextCursor = page?.nextCursor
  const confirmTitle = confirming
    ? (confirming.kind === 'empty'
      ? tr('清空回收站？', 'Empty Trash?')
      : locale === 'en' ? `Permanently delete "${confirming.book.title}"?` : `彻底删除《${confirming.book.title}》？`)
    : ''
  const confirmNote = confirming?.kind === 'empty'
    ? tr('将永久删除回收站内全部书籍的应用内副本、阅读进度、书签和笔记，无法恢复。不会删除你的原始文件。',
        'This permanently deletes all in-app copies, progress, bookmarks, and notes in Trash and cannot be undone. Your original files will not be deleted.')
    : tr('将永久删除应用内副本、阅读进度、书签和笔记，无法恢复。不会删除你的原始文件。',
        'This permanently deletes the in-app copy, progress, bookmarks, and notes and cannot be undone. Your original file will not be deleted.')
  const confirmButtonLabel = confirming?.kind === 'empty'
    ? (purging ? tr('正在发起…', 'Starting…') : tr('确认清空回收站', 'Confirm Empty Trash'))
    : (purging ? tr('删除中…', 'Deleting…') : tr('确认彻底删除', 'Delete Permanently'))

  return <main className="trash-page" onKeyDown={event => {
    if (event.key === 'Escape' && !confirmDialog.current?.open) onBack()
  }}>
    <div className="trash-content">
      <button type="button" className="toolbar-button trash-back" autoFocus onClick={onBack}>
        <span aria-hidden="true">← </span>{tr('返回书架', 'Back to Library')}
      </button>
      <div className="trash-header">
        <h1 ref={heading} tabIndex={-1}>{tr('回收站', 'Trash')}</h1>
        {page && page.items.length > 0 && (
          <button type="button" className="secondary-button trash-danger" aria-disabled={controlsBusy}
            onClick={event => openConfirm({ kind: 'empty' }, event.currentTarget)}>{tr('清空回收站', 'Empty Trash')}</button>
        )}
      </div>
      {error && <p className="trash-feedback" role="alert">
        {error.message} <button type="button" className="secondary-button" onClick={event => {
          focusHeadingIfNeeded(event.currentTarget)
          error.retry()
        }}>{tr('重试', 'Retry')}</button>
      </p>}
      <p className="trash-status" role="status">
        {busy ? tr('正在处理回收站…', 'Loading Trash…')
          : emptyActive ? (locale === 'en' ? `Emptying Trash (${emptyTask.processed}/${emptyTask.total})…` : `正在清空回收站（${emptyTask.processed}/${emptyTask.total}）…`)
          : notice}
      </p>
      {emptyTask && <section className="trash-empty-task" aria-label={tr('清空回收站任务', 'Empty Trash task')}>
        <div className="trash-empty-task-header">
          <strong>{emptyActive
            ? (locale === 'en' ? `Emptying Trash · ${emptyTask.processed} / ${emptyTask.total}` : `正在清空回收站 · ${emptyTask.processed} / ${emptyTask.total}`)
            : (locale === 'en'
              ? `Empty Trash result: ${emptyTask.succeeded} deleted, ${emptyTask.failed} failed${emptyTask.cancelled > 0 ? `, ${emptyTask.cancelled} cancelled` : ''}`
              : `清空回收站结果：成功 ${emptyTask.succeeded} 本，失败 ${emptyTask.failed} 本${emptyTask.cancelled > 0 ? `，取消 ${emptyTask.cancelled} 本` : ''}`)}</strong>
          {emptyActive
            ? <button type="button" className="secondary-button" disabled={cancellingEmpty}
              onClick={() => void cancelEmptyTask()}>{cancellingEmpty ? tr('正在取消…', 'Cancelling…') : tr('取消清空', 'Cancel')}</button>
            : <button type="button" className="secondary-button" onClick={() => setEmptyTask(null)}>{tr('关闭结果', 'Dismiss')}</button>}
        </div>
        {emptyActive && <progress aria-label={tr('清空回收站进度', 'Empty Trash progress')} value={emptyTask.processed} max={emptyTask.total || 1} />}
        {!emptyActive && emptyTask.failures.length > 0 && <div className="trash-failure-list">
          <p role="alert">{tr('以下书籍未能彻底删除，其余书籍已正常处理，你的原始文件不受影响：', 'The following books could not be permanently deleted. Other books succeeded and your original files were not affected:')}</p>
          <ul>
            {emptyTask.failures.map(item => <li key={item.bookId}>
              <strong>{locale === 'en' ? item.title : `《${item.title}》`}</strong>
              <small>{item.code} · {localizeMessage(item.message, locale)}</small>
            </li>)}
          </ul>
        </div>}
      </section>}
      {page && (page.items.length ? <ul className="trash-list">
        {page.items.map(book => <li key={book.id}>
          <div>
            <strong>{book.title}</strong>
            <small>{book.author && `${book.author} · `}{tr('删除于 ', 'Deleted ')}<time dateTime={book.deletedAt}>
              {deletedDate.format(new Date(book.deletedAt))}
            </time></small>
          </div>
          <div className="trash-actions">
            <button type="button" className="secondary-button" aria-disabled={controlsBusy}
              aria-label={locale === 'en' ? `Restore "${book.title}"` : `恢复《${book.title}》`}
              onClick={event => restore(book, event.currentTarget)}>{tr('恢复', 'Restore')}</button>
            <button type="button" className="secondary-button trash-danger" aria-disabled={controlsBusy}
              aria-label={locale === 'en' ? `Permanently delete "${book.title}"` : `彻底删除《${book.title}》`}
              onClick={event => openConfirm({ kind: 'single', book }, event.currentTarget)}>{tr('彻底删除', 'Delete')}</button>
          </div>
        </li>)}
      </ul> : !controlsBusy && !error && <p className="trash-empty">{tr('回收站为空', 'Trash is empty')}</p>)}
      {nextCursor && <button type="button" className="secondary-button" aria-disabled={controlsBusy}
        onClick={event => loadMore(nextCursor, event.currentTarget)}>{tr('加载更多', 'Load more')}</button>}
    </div>
    <dialog ref={confirmDialog} className="trash-confirm" aria-labelledby="trash-purge-title" aria-describedby="trash-purge-note"
      onKeyDown={event => event.stopPropagation()}
      onCancel={event => {
        event.preventDefault()
        if (!purging) closeConfirm(true)
      }}>
      <h2 id="trash-purge-title">{confirmTitle}</h2>
      <p id="trash-purge-note">{confirmNote}</p>
      {confirmError && <p role="alert">{confirmError}</p>}
      <div className="theme-dialog-actions">
        <button type="button" className="secondary-button" disabled={purging} onClick={() => closeConfirm(true)}>{tr('取消', 'Cancel')}</button>
        <button type="button" className="primary-button" disabled={purging} onClick={() => void confirmAction()}>
          {confirmButtonLabel}
        </button>
      </div>
    </dialog>
  </main>
}
