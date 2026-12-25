import { useEffect, useRef, useState } from 'react'
import type { AnnotationMarkKind, AnnotationRecord } from '../../../shared/ipc/contracts'
import type { Locator } from '../../../shared/locator'
import { ExportBook } from './ExportBook'
import type { SearchIndexState } from '../../../shared/search'
import { MAX_TEXT_SNIPPET_LENGTH } from '../../../shared/validation'
import { localizeMessage, useLocale, useTr, type ResolvedLocale } from '../../i18n'
import { requestSearchIndexStatus } from '../../services/search-index-status'

export interface AnnotationPanelTarget {
  readonly offset: number
  readonly matchedText: string
  readonly orphaned: boolean
}

interface Props {
  page?: { items: AnnotationRecord[]; error?: string }
  book?: { id: string; contentHash: string; title?: string }
  target?: AnnotationPanelTarget | null
  reload: () => void
  onClose: () => void
  offsetFor: (item: AnnotationRecord) => number | null
  onNavigate: (offset: number) => void
  locatorFor?: (item: AnnotationRecord) => Locator | null
  onNavigateLocator?: (locator: Locator) => void
}

function formatAnnotationSource(item: AnnotationRecord, locale: ResolvedLocale, bookTitle?: string): string {
  const rawTitle = item.chapterTitle?.trim()
  const location = (rawTitle ? localizeMessage(rawTitle, locale) : '')
    || (item.start.format === 'pdf'
      ? (locale === 'en' ? `Page ${item.start.pageIndex + 1}` : `第 ${item.start.pageIndex + 1} 页`)
      : item.start.format === 'epub'
        ? (locale === 'en' ? `Section ${item.start.spineIndex + 1}` : `第 ${item.start.spineIndex + 1} 节`)
        : (locale === 'en' ? 'No chapter' : '未分章'))
  if (!bookTitle) return location
  return locale === 'en' ? `${bookTitle} · ${location}` : `《${bookTitle}》 · ${location}`
}

function foldAscii(text: string): string {
  return text.replace(/[A-Z]/g, letter => letter.toLowerCase())
}

function markMatchesTarget(item: AnnotationRecord, matchedText: string): boolean {
  const needle = foldAscii(matchedText)
  if (!needle) return false
  return (item.quote !== null && foldAscii(item.quote).includes(needle)) ||
    (item.note !== null && foldAscii(item.note).includes(needle))
}

const INDEX_REFRESH_DELAY_MS = 150

function AnnotationIndexStatus({ bookId, contentHash, page }: { bookId: string; contentHash: string; page: Props['page'] }) {
  const locale = useLocale()
  const tr = useTr()
  const indexMessages = locale === 'en'
    ? {
        failed: 'Search index update failed.',
        stale: 'Search index needs an update.',
        unindexed: 'Search index has not been built yet.',
        queued: 'Search index update is queued.',
        indexing: 'Updating search index…',
        unavailable: 'Unable to read search index status right now.',
      }
    : {
        failed: '搜索索引更新失败。',
        stale: '搜索索引有待更新。',
        unindexed: '搜索索引尚未建立。',
        queued: '搜索索引更新已排队。',
        indexing: '正在更新搜索索引…',
        unavailable: '暂时无法读取搜索索引状态。',
      }
  const [state, setState] = useState<SearchIndexState | 'unavailable'>()
  const [retrying, setRetrying] = useState(false)
  const controls = useRef<{ refresh(): void; retry(rebuild: boolean): void }>(null)

  useEffect(() => {
    let active = true, running = false
    let pending: boolean | null = null
    let timer: ReturnType<typeof setTimeout> | undefined
    const refresh = () => {
      if (timer !== undefined) return
      timer = setTimeout(() => { timer = undefined; void request(false) }, INDEX_REFRESH_DELAY_MS)
    }
    async function readStatus(retry: boolean) {
      if (!retry) return requestSearchIndexStatus(bookId, () => active)
      const response = await window.congRead.search.status({ schemaVersion: 1, bookId, retry: true })
      return response.ok ? response.value : null
    }
    async function request(retry: boolean) {
      if (!active) return
      if (running) { pending = retry || pending === true; return }
      running = true
      try {
        const status = await readStatus(retry)
        if (active) setState(status?.bookId === bookId && status.contentHash === contentHash ? status.state : 'unavailable')
      } catch { if (active) setState('unavailable') }
      finally {
        running = false
        if (active && retry) {
          setRetrying(false)
          refresh()
        }
        if (pending !== null) {
          const next = pending
          pending = null
          void request(next)
        }
      }
    }
    controls.current = { refresh, retry: rebuild => { setRetrying(rebuild); void request(rebuild) } }
    let taskStates: string | undefined, unsubscribe: (() => void) | undefined
    try {
      unsubscribe = window.congRead.tasks?.subscribe(snapshots => {
        const next = JSON.stringify(snapshots.filter(task => task.type === 'index').map(task => [task.id, task.state]))
        if (next !== taskStates) { taskStates = next; refresh() }
      })
    } catch { /* The user can still read and retry the index status through IPC. */ }
    void request(false)
    return () => {
      active = false
      controls.current = null
      clearTimeout(timer)
      unsubscribe?.()
    }
  }, [bookId, contentHash])

  useEffect(() => { if (page) controls.current?.refresh() }, [page])
  if (!state || state === 'ready' || state === 'unsupported') return null
  const unavailable = state === 'unavailable'
  const canRetry = state !== 'queued' && state !== 'indexing'
  return <div className="book-search-status">
    <p role="status">{retrying ? tr('正在请求重试搜索索引…', 'Requesting search index retry…') : indexMessages[state]}</p>
    {canRetry && <button className="secondary-button" disabled={retrying} onClick={() => controls.current?.retry(!unavailable)}>
      {unavailable ? tr('重查索引状态', 'Recheck status') : tr('重试搜索索引', 'Retry indexing')}
    </button>}
  </div>
}

function MarkDialog({ item, removing, onClose, reload }: {
  item: AnnotationRecord; removing: boolean; onClose: () => void; reload: () => void
}) {
  const locale = useLocale()
  const tr = useTr()
  const labels: Record<AnnotationMarkKind, string> = locale === 'en'
    ? { highlight: 'Highlight', underline: 'Underline', note: 'Note' }
    : { highlight: '高亮', underline: '下划线', note: '笔记' }
  const dialog = useRef<HTMLDialogElement>(null)
  const [kind, setKind] = useState<AnnotationMarkKind>(item.kind === 'bookmark' ? 'note' : item.kind)
  const [note, setNote] = useState(item.note ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const title = removing ? tr('删除批注', 'Delete Annotation') : tr('编辑批注', 'Edit Annotation')
  useEffect(() => { dialog.current?.showModal() }, [])

  async function submit() {
    const target = { bookId: item.bookId, annotationId: item.id, expectedUpdatedAt: item.updatedAt }
    setBusy(true)
    try {
      const result = removing ? await window.congRead.annotations.deleteMark(target)
        : await window.congRead.annotations.update({ ...target, kind, note: kind === 'note' ? note : null })
      if (!result.ok) {
        if (result.error.code === 'CONFLICT') reload()
        return setError(localizeMessage(result.error.message, locale))
      }
      reload()
      dialog.current?.close()
      onClose()
    } catch {
      setError(tr('操作失败，请重试。', 'Operation failed. Please try again.'))
    } finally {
      setBusy(false)
    }
  }

  return <dialog ref={dialog} className="theme-dialog annotation-note" aria-label={title}
    onCancel={event => { event.preventDefault(); if (!busy) { dialog.current?.close(); onClose() } }}>
    <h2>{title}</h2>
    <blockquote>{item.quote}</blockquote>
    {removing ? <p>{tr('删除后无法恢复。', 'This cannot be undone.')}</p> : <>
      <label>{tr('批注类型 ', 'Type ')}<select value={kind} disabled={busy} onChange={event => setKind(event.target.value as AnnotationMarkKind)}>
        {Object.entries(labels).map(([key, value]) => <option key={key} value={key}>{value}</option>)}
      </select></label>
      {kind === 'note' ? <textarea aria-label={tr('笔记内容', 'Note text')} value={note} maxLength={MAX_TEXT_SNIPPET_LENGTH}
        disabled={busy} onChange={event => setNote(event.target.value)} />
        : item.note && <p>{tr('更改类型后将移除笔记内容。', 'Changing the type will remove the note text.')}</p>}
    </>}
    {error && <p role="alert">{error}</p>}
    <div className="theme-dialog-actions">
      <button className="secondary-button" disabled={busy} onClick={() => { dialog.current?.close(); onClose() }}>{tr('取消', 'Cancel')}</button>
      <button className="primary-button" disabled={busy || (!removing && kind === 'note' && !note.trim())}
        onClick={() => void submit()}>{removing ? tr('确认删除', 'Confirm delete') : tr('保存', 'Save')}</button>
    </div>
  </dialog>
}

export function AnnotationPanel({ page, book, target, reload, onClose, offsetFor, onNavigate, locatorFor, onNavigateLocator }: Props) {
  const locale = useLocale()
  const tr = useTr()
  const labels: Record<AnnotationMarkKind, string> = locale === 'en'
    ? { highlight: 'Highlight', underline: 'Underline', note: 'Note' }
    : { highlight: '高亮', underline: '下划线', note: '笔记' }
  const close = useRef<HTMLButtonElement>(null)
  const highlightedRef = useRef<HTMLLIElement | null>(null)
  const [action, setAction] = useState<{ item: AnnotationRecord; removing: boolean }>()
  const [limit, setLimit] = useState(30)
  useEffect(() => { close.current?.focus({ preventScroll: true }) }, [])

  const marks = page ? page.items.filter(item => item.kind !== 'bookmark') : []
  const matchedIndex = target && page && !page.error
    ? (() => {
        const exact = marks.findIndex(item =>
          Boolean(item.orphaned) === target.orphaned &&
          (target.orphaned || (item.start.format === 'txt' && item.start.offset === target.offset)) &&
          markMatchesTarget(item, target.matchedText),
        )
        if (exact !== -1) return exact
        return marks.findIndex(item => markMatchesTarget(item, target.matchedText))
      })()
    : -1
  const matchedId = matchedIndex >= 0 ? marks[matchedIndex]!.id : null
  const targetMissing = Boolean(target && page && !page.error && matchedId === null)
  const visibleLimit = matchedIndex >= 0 ? Math.max(limit, matchedIndex + 1) : limit

  useEffect(() => {
    if (matchedId) highlightedRef.current?.scrollIntoView?.({ block: 'nearest' })
  }, [matchedId])

  return <aside id="book-annotations" role="region" aria-label={tr('批注列表', 'Notes & highlights')} className="book-search-panel annotation-panel">
    <div className="book-search-heading">
      <h2>{tr('批注', 'Notes')}</h2>
      <button className="toolbar-button" ref={close} aria-label={tr('关闭批注', 'Close notes')} onClick={onClose}>×</button>
    </div>
    {book && <AnnotationIndexStatus key={`${book.id}:${book.contentHash}`} bookId={book.id} contentHash={book.contentHash} page={page} />}
    {targetMissing && <p className="book-search-status" role="status">
      {tr('该批注可能已被删除或修改，已为你显示当前批注列表。', 'This annotation may have been edited or removed. Showing the current list.')}
    </p>}
    {!page ? <p role="status">{tr('正在读取批注…', 'Loading notes…')}</p> : page.error ?
      <div role="alert">{localizeMessage(page.error, locale)} <button className="secondary-button" onClick={reload}>{tr('重试', 'Retry')}</button></div> :
      !marks.length && <p className="book-search-status">{tr('还没有批注。', 'No highlights or notes yet.')}</p>}
    {page && <ul className="book-search-snippets">
      {marks.slice(0, visibleLimit).map(item => {
        const locator = locatorFor?.(item) ?? null
        const offset = locator ? null : offsetFor(item)
        const canNavigate = locator !== null || offset !== null
        const highlighted = item.id === matchedId
        return <li key={item.id} ref={highlighted ? highlightedRef : undefined} data-highlighted={highlighted || undefined}>
          <strong>{labels[item.kind as AnnotationMarkKind]}</strong> {item.chapterTitle ? localizeMessage(item.chapterTitle, locale) : null}
          <blockquote>{item.quote}</blockquote>
          {item.note && <p>{item.note}</p>}
          {!canNavigate && (
            <p className="book-search-status">
              {locale === 'en'
                ? `Original passage may have moved (source: ${formatAnnotationSource(item, locale, book?.title)}). The excerpt is preserved and editable.`
                : `原文位置可能已变化（出处：${formatAnnotationSource(item, locale, book?.title)}）。摘录已保留，仍可编辑批注。`}
            </p>
          )}
          <div>
            <button className="toolbar-button" disabled={!canNavigate}
              onClick={() => {
                if (locator && onNavigateLocator) onNavigateLocator(locator)
                else if (offset !== null) onNavigate(offset)
              }}>{tr('跳回原文', 'Jump to passage')}</button>
            <button className="toolbar-button" onClick={() => setAction({ item, removing: false })}>{tr('编辑', 'Edit')}</button>
            <button className="toolbar-button" onClick={() => setAction({ item, removing: true })}>{tr('删除', 'Delete')}</button>
          </div>
        </li>
      })}
      {visibleLimit < marks.length && <li><button className="secondary-button" onClick={() => setLimit(visibleLimit + 30)}>
        {tr('显示更多', 'Show more')}
      </button></li>}
    </ul>}
    {book && <ExportBook key={book.id} bookId={book.id} />}
    {action && <MarkDialog {...action} reload={reload} onClose={() => setAction(undefined)} />}
  </aside>
}
