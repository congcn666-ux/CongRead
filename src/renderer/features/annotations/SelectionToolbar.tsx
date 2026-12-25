import { useEffect, useRef, useState, type RefObject } from 'react'
import type { BookContent, TextBlock } from '../../../shared/models'
import type { AnnotationMarkKind } from '../../../shared/ipc/contracts'
import { MAX_TEXT_SNIPPET_LENGTH } from '../../../shared/validation'
import { localizeMessage, useLocale, useTr } from '../../i18n'
import { captureAnnotationSelection, capturePdfAnnotationSelection, type AnnotationSelection } from './selection'

interface Props {
  onCreated: () => void
  scrollRef: RefObject<HTMLDivElement | null>
  stageRef?: RefObject<HTMLDivElement | null>
  content: BookContent
  blocks: readonly TextBlock[]
}

export function SelectionToolbar({ scrollRef, stageRef, content, blocks, onCreated }: Props) {
  const locale = useLocale()
  const tr = useTr()
  const [target, setTarget] = useState<{ selection: AnnotationSelection | 'too-long', rect: DOMRect } | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const group = useRef<HTMLDivElement>(null)
  const dialog = useRef<HTMLDialogElement>(null)

  function dismiss() {
    dialog.current?.close()
    setNote(null)
    setTarget(null)
    setError('')
    document.getSelection()?.removeAllRanges()
    const focusTarget = scrollRef.current ?? stageRef?.current?.querySelector<HTMLElement>('.pdf-reader')
    focusTarget?.focus({ preventScroll: true })
  }

  const editing = note !== null
  useEffect(() => {
    if (editing) {
      dialog.current?.showModal()
      dialog.current?.querySelector('textarea')?.focus()
    }
  }, [editing])

  useEffect(() => {
    if (editing || saving) return
    if (content.pdf) {
      const stage = stageRef?.current
      if (!stage) return
      function updatePdf() {
        const pdfRoot = stage!.querySelector<HTMLElement>('.pdf-reader[data-book-id]')
        const scroller = pdfRoot?.querySelector<HTMLElement>('.pdf-scroller')
        if (!pdfRoot) return setTarget(null)
        const selection = capturePdfAnnotationSelection(pdfRoot, content)
        setError('')
        if (!selection) return setTarget(null)
        const range = document.getSelection()?.getRangeAt(0)
        if (!range) return setTarget(null)
        const rect = range.getBoundingClientRect()
        const bounds = (scroller ?? pdfRoot).getBoundingClientRect()
        setTarget(rect.bottom < bounds.top || rect.top > bounds.bottom ? null : { selection, rect })
      }
      document.addEventListener('selectionchange', updatePdf)
      stage.addEventListener('scroll', updatePdf, true)
      window.addEventListener('resize', updatePdf)
      return () => {
        document.removeEventListener('selectionchange', updatePdf)
        stage.removeEventListener('scroll', updatePdf, true)
        window.removeEventListener('resize', updatePdf)
      }
    }
    const scroll = scrollRef.current
    const article = scroll?.querySelector('article')
    if (!scroll || !article) return
    function update() {
      const selection = captureAnnotationSelection(article!, content, blocks)
      setError('')
      if (!selection) return setTarget(null)
      const rect = document.getSelection()!.getRangeAt(0).getBoundingClientRect()
      const bounds = scroll!.getBoundingClientRect()
      setTarget(rect.bottom < bounds.top || rect.top > bounds.bottom ? null : { selection, rect })
    }
    document.addEventListener('selectionchange', update)
    scroll.addEventListener('scroll', update)
    window.addEventListener('resize', update)
    return () => {
      document.removeEventListener('selectionchange', update)
      scroll.removeEventListener('scroll', update)
      window.removeEventListener('resize', update)
    }
  }, [content, blocks, scrollRef, stageRef, editing, saving])

  useEffect(() => {
    if (!target || editing || saving) return
    function keys(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        dismiss()
      } else if (event.key === 'Tab' && !event.shiftKey && document.activeElement === scrollRef.current) {
        const first = group.current?.querySelector('button')
        if (first) {
          event.preventDefault()
          first.focus({ preventScroll: true })
        }
      }
    }
    document.addEventListener('keydown', keys, true)
    return () => document.removeEventListener('keydown', keys, true)
  }, [target, editing, saving])

  async function save(kind: AnnotationMarkKind) {
    if (!target || target.selection === 'too-long' || saving) return
    setSaving(true)
    setError('')
    try {
      const result = await window.congRead.annotations.create({ ...target.selection, kind, note })
      if (!result.ok) return setError(localizeMessage(result.error.message, locale))
      if (group.current?.isConnected) {
        onCreated()
        dismiss()
      }
    } catch {
      setError(tr('批注未保存，请重试', 'Annotation could not be saved. Try again.'))
    } finally {
      setSaving(false)
    }
  }

  if (!target) return null
  const { rect, selection } = target
  const above = rect.top > 80
  return <>
    <div ref={group} role="group" aria-label={tr('选区批注', 'Selection annotations')} className="selection-toolbar"
      style={{ left: Math.max(124, Math.min(innerWidth - 124, rect.left + rect.width / 2)), top: above ? rect.top - 8 : Math.min(innerHeight - 80, rect.bottom + 8),
        transform: above ? 'translate(-50%, -100%)' : 'translateX(-50%)' }}
      onPointerDown={event => event.preventDefault()}>
      {selection === 'too-long' ? <span role="status">
        {locale === 'en' ? `Select up to ${MAX_TEXT_SNIPPET_LENGTH} characters` : `请选择不超过 ${MAX_TEXT_SNIPPET_LENGTH} 个字符`}
      </span> : <>
        <button disabled={saving} onClick={() => void save('highlight')}>{tr('高亮', 'Highlight')}</button>
        <button disabled={saving} onClick={() => void save('underline')}>{tr('下划线', 'Underline')}</button>
        <button disabled={saving} onClick={() => { setError(''); setNote('') }}>{tr('写笔记', 'Add Note')}</button>
        {!editing && error && <span role="alert">{error}</span>}
      </>}
    </div>
    {selection !== 'too-long' && editing && <dialog ref={dialog} className="theme-dialog annotation-note"
      aria-label={tr('写笔记', 'Add Note')} onCancel={event => { event.preventDefault(); if (!saving) dismiss() }}>
      <h2>{tr('写笔记', 'Add Note')}</h2>
      <blockquote>{selection.quote}</blockquote>
      <textarea aria-label={tr('笔记内容', 'Note text')} placeholder={tr('记录你的想法', 'Write your note')} value={note} disabled={saving}
        maxLength={MAX_TEXT_SNIPPET_LENGTH} onChange={event => setNote(event.target.value)} />
      {error && <p role="alert">{error}</p>}
      <div className="theme-dialog-actions">
        <button className="secondary-button" disabled={saving} onClick={dismiss}>{tr('取消', 'Cancel')}</button>
        <button className="primary-button" disabled={!note.trim() || saving} onClick={() => void save('note')}>{tr('保存笔记', 'Save Note')}</button>
      </div>
    </dialog>}
  </>
}
