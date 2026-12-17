import { useEffect, useRef, useState } from 'react'
import { MAX_BOOK_TAGS, normalizeTagName, type BookStatus, type ShelfBook, type Tag } from '../../../shared/domain'
import type { ShelfData } from './useShelf'

export const statusLabels = { unread: '未读', reading: '正在读', finished: '已读' }

interface Props {
  book: ShelfBook
  data: ShelfData
  onChange: (data: ShelfData) => void
  onClose: () => void
}

export function OrganizeDialog({ book, data, onChange, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const [status, setStatus] = useState(book.status)
  const [selected, setSelected] = useState(book.tagIds)
  const [name, setName] = useState('')
  const [editing, setEditing] = useState<Tag>()
  const [removing, setRemoving] = useState<Tag>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => { dialog.current?.showModal() }, [])
  const close = () => { dialog.current?.close(); onClose() }

  async function run(operation: () => Promise<void>) {
    setBusy(true)
    setError('')
    try { await operation() }
    catch { setError('无法保存更改，请重试。') }
    finally { setBusy(false) }
  }

  async function save() {
    const result = await window.congRead.library.organize({ bookId: book.id, status, tagIds: [...selected] })
    if (!result.ok) return setError(result.error.message)
    const books = new Map(data.books)
    books.set(book.id, { ...book, status: result.value.status, tagIds: result.value.tagIds })
    onChange({ ...data, books })
    close()
  }

  function resetTag() {
    setEditing(undefined)
    setRemoving(undefined)
    setName('')
    setError('')
  }

  async function saveTag() {
    const normalized = normalizeTagName(name)
    if (!normalized) return setError('请输入 1 至 100 个字符的标签名。')
    const result = await window.congRead.library.saveTag({ id: editing?.id ?? null, name: normalized })
    if (!result.ok) return setError(result.error.message)
    const tag = result.value
    onChange({ ...data, tags: new Map(data.tags).set(tag.id, tag) })
    if (!editing && selected.length < MAX_BOOK_TAGS) setSelected([...selected, tag.id])
    resetTag()
  }

  async function removeTag(tag: Tag) {
    const result = await window.congRead.library.deleteTag({ id: tag.id })
    if (!result.ok) return setError(result.error.message)
    const tags = new Map(data.tags)
    tags.delete(tag.id)
    const books = new Map(data.books)
    for (const row of books.values()) {
      if (row.tagIds.includes(tag.id)) books.set(row.id, { ...row, tagIds: row.tagIds.filter(id => id !== tag.id) })
    }
    onChange({ books, tags })
    setSelected(selected.filter(id => id !== tag.id))
    resetTag()
  }

  return <dialog ref={dialog} className="organize-dialog" aria-label="整理书籍"
    onCancel={event => { event.preventDefault(); if (!busy) close() }}>
    <h2>{book.title}</h2>
    <fieldset disabled={busy}>
      <label className="organize-status">阅读状态
        <select value={status} onChange={e => setStatus(e.target.value as BookStatus)}>
          {Object.entries(statusLabels).map(([key, label]) => <option value={key} key={key}>{label}</option>)}
        </select>
      </label>
      <h3>标签 <small>已选 {selected.length} 项</small></h3>
      <p>新建、改名和删除标签会立即应用到整个书架。</p>
      <form onSubmit={e => { e.preventDefault(); void run(saveTag) }}>
        <input ref={input} aria-label="标签名称" placeholder="输入标签名称" value={name} onChange={e => setName(e.target.value)} />
        <button className="secondary-button" disabled={!name.trim()}>{editing ? '确认改名' : '新建标签'}</button>
        {editing && <button className="toolbar-button" type="button" onClick={resetTag}>取消改名</button>}
      </form>
      <div className="organize-tags">
        {!data.tags.size && <p>还没有标签。新建后可同时选择多个标签。</p>}
        {[...data.tags.values()].map(tag => {
          const checked = selected.includes(tag.id)
          return <div key={tag.id}>
            <label><input type="checkbox" checked={checked} disabled={!checked && selected.length >= MAX_BOOK_TAGS}
              onChange={() => setSelected(checked ? selected.filter(id => id !== tag.id) : [...selected, tag.id])} />
              <span>{tag.name}</span></label>
            <button className="toolbar-button" aria-label={'重命名标签《' + tag.name + '》'} onClick={() => {
              resetTag(); setEditing(tag); setName(tag.name); input.current?.focus()
            }}>改名</button>
            <button className="toolbar-button" aria-label={'删除标签《' + tag.name + '》'}
              onClick={() => { resetTag(); setRemoving(tag) }}>删除</button>
          </div>
        })}
      </div>
      {removing && <div className="organize-confirm">
        <p>从所有书籍移除“{removing.name}”？书籍会保留。</p>
        <button className="toolbar-button" onClick={resetTag}>保留标签</button>
        <button className="toolbar-button" onClick={() => void run(() => removeTag(removing))}>确认删除</button>
      </div>}
      {error && <p role="alert">{error}</p>}
      <div className="theme-dialog-actions">
        <button className="secondary-button" onClick={close}>取消</button>
        <button className="primary-button" disabled={!!editing || !!removing} onClick={() => void run(save)}>保存</button>
      </div>
    </fieldset>
  </dialog>
}
