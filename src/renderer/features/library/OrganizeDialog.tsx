import { useEffect, useRef, useState } from 'react'
import { MAX_BOOK_TAGS, normalizeTagName, type BookStatus, type ShelfBook, type Tag } from '../../../shared/domain'
import { getBookStatusLabels, localizeMessage, useLocale, useTr } from '../../i18n'
import type { ShelfData } from './useShelf'

export const statusLabels = { unread: '未读', reading: '正在读', finished: '已读' }

interface Props {
  book: ShelfBook
  data: ShelfData
  onChange: (data: ShelfData) => void
  onClose: () => void
}

export function OrganizeDialog({ book, data, onChange, onClose }: Props) {
  const locale = useLocale()
  const tr = useTr()
  const labels = getBookStatusLabels(locale)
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
    catch { setError(tr('无法保存更改，请重试。', 'Unable to save changes. Please try again.')) }
    finally { setBusy(false) }
  }

  async function save() {
    const result = await window.congRead.library.organize({ bookId: book.id, status, tagIds: [...selected] })
    if (!result.ok) return setError(localizeMessage(result.error.message, locale))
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
    if (!normalized) return setError(tr('请输入 1 至 100 个字符的标签名。', 'Enter a tag name between 1 and 100 characters.'))
    const result = await window.congRead.library.saveTag({ id: editing?.id ?? null, name: normalized })
    if (!result.ok) return setError(localizeMessage(result.error.message, locale))
    const tag = result.value
    onChange({ ...data, tags: new Map(data.tags).set(tag.id, tag) })
    if (!editing && selected.length < MAX_BOOK_TAGS) setSelected([...selected, tag.id])
    resetTag()
  }

  async function removeTag(tag: Tag) {
    const result = await window.congRead.library.deleteTag({ id: tag.id })
    if (!result.ok) return setError(localizeMessage(result.error.message, locale))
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

  return <dialog ref={dialog} className="organize-dialog" aria-label={tr('整理书籍', 'Organize book')}
    onCancel={event => { event.preventDefault(); if (!busy) close() }}>
    <h2>{book.title}</h2>
    <fieldset disabled={busy}>
      <label className="organize-status">{tr('阅读状态', 'Reading status')}
        <select value={status} onChange={e => setStatus(e.target.value as BookStatus)}>
          {Object.entries(labels).map(([key, label]) => <option value={key} key={key}>{label}</option>)}
        </select>
      </label>
      <h3>{tr('标签', 'Tags')} <small>{locale === 'en' ? `${selected.length} selected` : `已选 ${selected.length} 项`}</small></h3>
      <p>{tr('新建、改名和删除标签会立即应用到整个书架。', 'Creating, renaming, or deleting tags applies to your whole library immediately.')}</p>
      <form onSubmit={e => { e.preventDefault(); void run(saveTag) }}>
        <input ref={input} aria-label={tr('标签名称', 'Tag name')} placeholder={tr('输入标签名称', 'Enter tag name')} value={name} onChange={e => setName(e.target.value)} />
        <button className="secondary-button" disabled={!name.trim()}>
          {editing ? tr('确认改名', 'Save rename') : tr('新建标签', 'New tag')}
        </button>
        {editing && <button className="toolbar-button" type="button" onClick={resetTag}>{tr('取消改名', 'Cancel rename')}</button>}
      </form>
      <div className="organize-tags">
        {!data.tags.size && <p>{tr('还没有标签。新建后可同时选择多个标签。', 'No tags yet. Create tags to organize books.')}</p>}
        {[...data.tags.values()].map(tag => {
          const checked = selected.includes(tag.id)
          return <div key={tag.id}>
            <label><input type="checkbox" checked={checked} disabled={!checked && selected.length >= MAX_BOOK_TAGS}
              onChange={() => setSelected(checked ? selected.filter(id => id !== tag.id) : [...selected, tag.id])} />
              <span>{tag.name}</span></label>
            <button className="toolbar-button" aria-label={locale === 'en' ? `Rename tag "${tag.name}"` : '重命名标签《' + tag.name + '》'} onClick={() => {
              resetTag(); setEditing(tag); setName(tag.name); input.current?.focus()
            }}>{tr('改名', 'Rename')}</button>
            <button className="toolbar-button" aria-label={locale === 'en' ? `Delete tag "${tag.name}"` : '删除标签《' + tag.name + '》'}
              onClick={() => { resetTag(); setRemoving(tag) }}>{tr('删除', 'Delete')}</button>
          </div>
        })}
      </div>
      {removing && <div className="organize-confirm">
        <p>{locale === 'en'
          ? `Remove "${removing.name}" from all books? Your books will be kept.`
          : `从所有书籍移除“${removing.name}”？书籍会保留。`}</p>
        <button className="toolbar-button" onClick={resetTag}>{tr('保留标签', 'Keep tag')}</button>
        <button className="toolbar-button" onClick={() => void run(() => removeTag(removing))}>{tr('确认删除', 'Confirm delete')}</button>
      </div>}
      {error && <p role="alert">{error}</p>}
      <div className="theme-dialog-actions">
        <button className="secondary-button" onClick={close}>{tr('取消', 'Cancel')}</button>
        <button className="primary-button" disabled={!!editing || !!removing} onClick={() => void run(save)}>{tr('保存', 'Save')}</button>
      </div>
    </fieldset>
  </dialog>
}
