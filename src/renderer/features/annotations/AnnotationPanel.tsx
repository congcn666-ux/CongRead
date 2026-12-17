import { useEffect, useRef, useState } from 'react'
import type { AnnotationMarkKind, AnnotationRecord } from '../../../shared/ipc/contracts'
import { MAX_TEXT_SNIPPET_LENGTH } from '../../../shared/validation'

const labels = { highlight: '高亮', underline: '下划线', note: '笔记' }

interface Props {
  page?: { items: AnnotationRecord[]; error?: string }
  reload: () => void
  onClose: () => void
  offsetFor: (item: AnnotationRecord) => number | null
  onNavigate: (offset: number) => void
}

function MarkDialog({ item, removing, onClose, reload }: {
  item: AnnotationRecord; removing: boolean; onClose: () => void; reload: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [kind, setKind] = useState<AnnotationMarkKind>(item.kind === 'bookmark' ? 'note' : item.kind)
  const [note, setNote] = useState(item.note ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const title = removing ? '删除批注' : '编辑批注'
  useEffect(() => { dialog.current?.showModal() }, [])

  async function submit() {
    const target = { bookId: item.bookId, annotationId: item.id, expectedUpdatedAt: item.updatedAt }
    setBusy(true)
    try {
      const result = removing ? await window.congRead.annotations.deleteMark(target)
        : await window.congRead.annotations.update({ ...target, kind, note: kind === 'note' ? note : null })
      if (!result.ok) {
        if (result.error.code === 'CONFLICT') reload()
        return setError(result.error.message)
      }
      reload()
      dialog.current?.close()
      onClose()
    } catch {
      setError('操作失败，请重试。')
    } finally {
      setBusy(false)
    }
  }

  return <dialog ref={dialog} className="theme-dialog annotation-note" aria-label={title}
    onCancel={event => { event.preventDefault(); if (!busy) { dialog.current?.close(); onClose() } }}>
    <h2>{title}</h2>
    <blockquote>{item.quote}</blockquote>
    {removing ? <p>删除后无法恢复。</p> : <>
      <label>批注类型 <select value={kind} disabled={busy} onChange={event => setKind(event.target.value as AnnotationMarkKind)}>
        {Object.entries(labels).map(([key, value]) => <option key={key} value={key}>{value}</option>)}
      </select></label>
      {kind === 'note' ? <textarea aria-label="笔记内容" value={note} maxLength={MAX_TEXT_SNIPPET_LENGTH}
        disabled={busy} onChange={event => setNote(event.target.value)} />
        : item.note && <p>更改类型后将移除笔记内容。</p>}
    </>}
    {error && <p role="alert">{error}</p>}
    <div className="theme-dialog-actions">
      <button className="secondary-button" disabled={busy} onClick={() => { dialog.current?.close(); onClose() }}>取消</button>
      <button className="primary-button" disabled={busy || (!removing && kind === 'note' && !note.trim())}
        onClick={() => void submit()}>{removing ? '确认删除' : '保存'}</button>
    </div>
  </dialog>
}

export function AnnotationPanel({ page, reload, onClose, offsetFor, onNavigate }: Props) {
  const close = useRef<HTMLButtonElement>(null)
  const [action, setAction] = useState<{ item: AnnotationRecord; removing: boolean }>()
  const [limit, setLimit] = useState(30)
  useEffect(() => { close.current?.focus({ preventScroll: true }) }, [])
  return <aside id="book-annotations" role="region" aria-label="批注列表" className="book-search-panel annotation-panel">
    <div className="book-search-heading">
      <h2>批注</h2>
      <button className="toolbar-button" ref={close} aria-label="关闭批注" onClick={onClose}>×</button>
    </div>
    {!page ? <p role="status">正在读取批注…</p> : page.error ?
      <div role="alert">{page.error} <button className="secondary-button" onClick={reload}>重试</button></div> :
      !page.items.length && <p className="book-search-status">还没有批注。</p>}
    {page && <ul className="book-search-snippets">
      {page.items.slice(0, limit).map(item => {
        if (item.kind === 'bookmark') return null
        const offset = offsetFor(item)
        return <li key={item.id}>
          <strong>{labels[item.kind]}</strong> {item.chapterTitle}
          <blockquote>{item.quote}</blockquote>
          {item.note && <p>{item.note}</p>}
          {offset === null && <p className="book-search-status">原文位置可能已变化。摘录已保留，仍可编辑批注。</p>}
          <div>
            <button className="toolbar-button" disabled={offset === null}
              onClick={() => offset !== null && onNavigate(offset)}>跳回原文</button>
            <button className="toolbar-button" onClick={() => setAction({ item, removing: false })}>编辑</button>
            <button className="toolbar-button" onClick={() => setAction({ item, removing: true })}>删除</button>
          </div>
        </li>
      })}
      {limit < page.items.length && <li><button className="secondary-button" onClick={() => setLimit(limit + 30)}>显示更多</button></li>}
    </ul>}
    {action && <MarkDialog {...action} reload={reload} onClose={() => setAction(undefined)} />}
  </aside>
}
