import { useEffect, useRef, useState } from 'react'
import type { EncodingPreview } from '../../../shared/encoding'
import { TXT_ENCODINGS, type Book, type Result, type SourceEncoding } from '../../../shared/models'

const unavailable = {
  missing: '这本书缺少原始文件，无法重新解码。仍可继续阅读当前正文。',
  mismatch: '原始文件与书库正文不匹配，无法重新解码。当前正文已保留。',
  invalid: '无法读取原始副本，无法重新解码。当前正文已保留。',
}

function Preview({ id, encoding }: { id: string, encoding: SourceEncoding }) {
  const [result, setResult] = useState<Result<EncodingPreview>>()
  useEffect(() => {
    let active = true
    void window.congRead.previewEncoding(id, encoding).then(response => {
      if (active) setResult(response)
    })
    return () => { active = false }
  }, [id, encoding])

  if (!result) return <p role="status">正在读取原始文件…</p>
  if (!result.ok) return <p role="alert">{result.error.code === 'DECODE_FAILED'
    ? '此编码无法解码正文，请尝试其他编码。' : result.error.message}</p>
  const preview = result.value
  if (preview.state !== 'available') return <p role="status">{unavailable[preview.state]}</p>
  return <>
    <p role="status">{preview.truncated ? '仅预览正文开头' : '正文预览'}</p>
    <div className="encoding-text" role="region" aria-label="正文预览" tabIndex={0}>{preview.text}</div>
  </>
}

export function EncodingPicker({ book, disabled }: { book: Book, disabled: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [selected, setSelected] = useState<SourceEncoding | null>(null)
  return <>
    <button type="button" className="toolbar-button encoding-trigger" aria-haspopup="dialog" disabled={disabled}
      onClick={() => { setSelected(book.sourceEncoding); dialog.current?.showModal() }}>
      编码 · {book.sourceEncoding.toUpperCase()}
    </button>
    <dialog ref={dialog} className="encoding-dialog" aria-labelledby="encoding-title"
      onKeyDown={event => event.stopPropagation()} onClose={() => setSelected(null)}>
      <h2 id="encoding-title">文本编码</h2>
      <p>当前编码为 {book.sourceEncoding.toUpperCase()}，预览不会更改正文。</p>
      <label className="typography-field">候选编码
        <select value={selected ?? book.sourceEncoding} onChange={event => setSelected(event.target.value as SourceEncoding)}>
          {TXT_ENCODINGS.map(value => <option key={value} value={value}>{value.toUpperCase()}</option>)}
        </select>
      </label>
      {selected && <Preview key={selected} id={book.id} encoding={selected} />}
      <div className="encoding-actions">
        <button type="button" className="secondary-button" onClick={() => dialog.current?.close()}>取消</button>
      </div>
    </dialog>
  </>
}
