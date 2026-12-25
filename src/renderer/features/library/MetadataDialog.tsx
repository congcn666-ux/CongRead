import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import type { BookMetadata } from '../../../shared/domain'
import type { Book } from '../../../shared/models'
import { localizeMessage, useLocale, useTr } from '../../i18n'
import { DefaultCover } from './DefaultCover'
import '../../styles/metadata.css'

type CoverDraft = { mode: 'unchanged' | 'default' } | { mode: 'selected'; preview: string }
type Operation = 'choose' | 'save'

export function MetadataDialog({ book, onClose, onSaved }: {
  book: Book
  onClose(): void
  onSaved(title: string): void
}) {
  const locale = useLocale()
  const tr = useTr()
  const headingId = useId()
  const dialog = useRef<HTMLDialogElement>(null)
  const mounted = useRef(false)
  const pendingCover = useRef(false)
  const busy = useRef(false)
  const [operation, setOperation] = useState<Operation | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [draft, setDraft] = useState<BookMetadata>({ title: book.title, author: null, description: null })
  const [imported, setImported] = useState<BookMetadata | null>(null)
  const [storedCover, setStoredCover] = useState<string | null>(null)
  const [cover, setCover] = useState<CoverDraft>({ mode: 'unchanged' })
  const [failedImage, setFailedImage] = useState<string | null>(null)
  const bookId = book.id

  useEffect(() => {
    const element = dialog.current
    mounted.current = true
    element?.showModal()
    return () => {
      mounted.current = false
      if (element?.open) element.close()
      if (pendingCover.current) {
        pendingCover.current = false
        void window.congRead.library.cover({ bookId, action: 'discard' }).catch(() => undefined)
      }
    }
  }, [bookId])

  useEffect(() => {
    let active = true
    const readFailure = locale === 'en' ? 'Unable to load book details. Please try again.' : '无法读取书籍信息，请重试。'
    setError(null)
    void window.congRead.library.metadata({ bookId, action: 'read' }).then((result) => {
      if (!active) return
      if (!result.ok) return setError(localizeMessage(result.error.message, locale))
      setDraft(result.value.current)
      setImported(result.value.imported)
    }, () => { if (active) setError(readFailure) })
    return () => { active = false }
  }, [bookId, attempt, locale])

  useEffect(() => {
    let active = true
    void window.congRead.library.cover({ bookId, action: 'thumbnail' }).then((result) => {
      if (active && result.ok) setStoredCover(result.value)
    }, () => undefined)
    return () => { active = false }
  }, [bookId])

  function close() {
    dialog.current?.close()
    onClose()
  }

  function cancel() {
    if (busy.current) return
    if (pendingCover.current) {
      pendingCover.current = false
      void window.congRead.library.cover({ bookId, action: 'discard' }).catch(() => undefined)
    }
    close()
  }

  async function run(next: Operation, action: () => Promise<void>, failure: string) {
    if (busy.current) return
    busy.current = true
    setOperation(next)
    setError(null)
    try { await action() }
    catch { if (mounted.current) setError(failure) }
    finally {
      busy.current = false
      if (mounted.current) setOperation(null)
    }
  }

  async function chooseCover() {
    const result = await window.congRead.library.cover({ bookId, action: 'choose' })
    if (!mounted.current) {
      if (result.ok && result.value) await window.congRead.library.cover({ bookId, action: 'discard' })
      return
    }
    if (!result.ok) return setError(localizeMessage(result.error.message, locale))
    if (result.value === null) return
    pendingCover.current = true
    setFailedImage(null)
    setCover({ mode: 'selected', preview: result.value })
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!imported || busy.current) return
    const metadata: BookMetadata = {
      title: draft.title.trim(),
      author: draft.author?.trim() || null,
      description: draft.description?.replace(/\r\n/g, '\n').trim() || null,
    }
    if (!metadata.title) return setError(tr('请输入书名。', 'Please enter a title.'))

    void run('save', async () => {
      const result = cover.mode === 'unchanged'
        ? await window.congRead.library.metadata({ bookId, action: 'save', metadata })
        : await window.congRead.library.cover({ bookId, action: 'save', mode: cover.mode, metadata })
      if (!mounted.current) return
      if (!result.ok) return setError(localizeMessage(result.error.message, locale))
      pendingCover.current = false
      onSaved(metadata.title)
      close()
    }, tr('无法保存书籍信息，请重试。', 'Unable to save book details. Please try again.'))
  }

  const preview = cover.mode === 'selected' ? cover.preview : cover.mode === 'default' ? null : storedCover

  return <dialog ref={dialog} className="metadata-dialog" aria-labelledby={headingId}
    onCancel={event => { event.preventDefault(); cancel() }}>
    <h2 id={headingId}>{tr('书籍信息', 'Book Details')}</h2>
    <form onSubmit={save}>
      {!imported && !error && <p role="status">{tr('正在读取书籍信息…', 'Loading book details…')}</p>}
      <fieldset disabled={!imported || operation !== null}>
        <div className="metadata-cover">
          {preview && preview !== failedImage
            ? <img key={preview} className="metadata-cover-preview" src={preview} alt={tr('封面预览', 'Cover preview')} width={74} height={98}
              onError={() => setFailedImage(preview)} />
            : <span className="metadata-cover-preview" role="img" aria-label={tr('默认封面预览', 'Default cover preview')}>
              <DefaultCover title={draft.title} contentHash={book.contentHash} />
            </span>}
          <div className="metadata-cover-actions">
            <button type="button" className="secondary-button" onClick={() => void run('choose', chooseCover, tr('无法选择封面，请重试。', 'Unable to choose cover. Please try again.'))}>
              {tr('选择封面', 'Choose cover')}
            </button>
            <button type="button" className="secondary-button" onClick={() => { setCover({ mode: 'default' }); setError(null) }}>
              {tr('使用默认封面', 'Use default cover')}
            </button>
          </div>
        </div>
        <label>{tr('书名', 'Title')}<input value={draft.title} onChange={event => setDraft({ ...draft, title: event.target.value })} /></label>
        <label>{tr('作者', 'Author')}<input value={draft.author ?? ''} onChange={event => setDraft({ ...draft, author: event.target.value })} /></label>
        <label>{tr('简介', 'Description')}<textarea rows={3} value={draft.description ?? ''}
          onChange={event => setDraft({ ...draft, description: event.target.value })} /></label>
      </fieldset>
      {error && <p role="alert">{error}</p>}
      <footer className="metadata-actions">
        {imported ? <button type="button" className="secondary-button" disabled={operation !== null}
          onClick={() => { setDraft(imported); setError(null) }}>{tr('恢复导入值', 'Reset to imported')}</button>
          : error && <button type="button" className="secondary-button" onClick={() => setAttempt(value => value + 1)}>{tr('重试', 'Retry')}</button>}
        <div>
          <button type="button" className="secondary-button" disabled={operation !== null} onClick={cancel}>{tr('取消', 'Cancel')}</button>
          <button type="submit" className="primary-button" disabled={!imported || operation !== null}>
            {operation === 'save' ? tr('保存中…', 'Saving…') : tr('保存', 'Save')}
          </button>
        </div>
      </footer>
    </form>
  </dialog>
}
