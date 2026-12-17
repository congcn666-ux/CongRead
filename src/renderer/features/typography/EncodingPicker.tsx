import { useEffect, useRef, useState } from 'react'
import type { EncodingPreview, EncodingImpact, EncodingSwitchResult } from '../../../shared/encoding'
import { TXT_ENCODINGS, type Book, type Result, type SourceEncoding } from '../../../shared/models'

const unavailable = {
  missing: '这本书缺少原始文件，无法重新解码。仍可继续阅读当前正文。',
  mismatch: '原始文件与书库正文不匹配，无法重新解码。当前正文已保留。',
  invalid: '无法读取原始副本，无法重新解码。当前正文已保留。',
}

export type SwitchEncoding = (encoding: SourceEncoding, signal: AbortSignal, revision?: string) => Promise<Result<EncodingSwitchResult>>

function Impact({ impact }: { impact: EncodingImpact }) {
  const details = [
    impact.found && `已匹配 ${impact.found} 处`,
    impact.lowConfidence && `其中 ${impact.lowConfidence} 处把握较低`,
    impact.ambiguous && `多处匹配 ${impact.ambiguous} 处`,
    impact.missing && `未找到 ${impact.missing} 处`,
  ].filter(Boolean)
  return <section className="encoding-impact" role="alert">
    <strong>请确认阅读位置的变化</strong>
    <p>{details.join('，')}。</p>
    {impact.lowConfidence > 0 && <p>部分引文与上下文不完全一致，迁移后的位置可能有偏差。</p>}
    {impact.progress === 'reset' && <p>无法确定原阅读位置，将从书首开始。</p>}
    {impact.ambiguous + impact.missing > (impact.progress === 'reset' ? 1 : 0) &&
      <p>无法定位的书签和批注会保留，暂时不能跳转。</p>}
  </section>
}

function Preview({ result }: { result?: Result<EncodingPreview> }) {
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

export function EncodingPicker({ book, disabled, onSwitch }: { book: Book, disabled: boolean, onSwitch: SwitchEncoding }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [selected, setSelected] = useState<SourceEncoding | null>(null)
  const [preview, setPreview] = useState<Result<EncodingPreview>>()
  const [confirmation, setConfirmation] = useState<Extract<EncodingSwitchResult, { state: 'confirmation' }>>()
  const [operation, setOperation] = useState<AbortController>()
  const [error, setError] = useState<string>()
  const choose = (encoding: SourceEncoding | null) => {
    setSelected(encoding)
    setPreview(undefined)
    setConfirmation(undefined)
    setError(undefined)
  }

  useEffect(() => {
    if (!selected) return
    let active = true
    void window.congRead.previewEncoding(book.id, selected).then(response => {
      if (active) setPreview(response)
    })
    return () => { active = false }
  }, [book.id, selected])

  const apply = async () => {
    if (!selected || operation) return
    const controller = new AbortController()
    setOperation(controller)
    setError(undefined)
    try {
      const result = await onSwitch(selected, controller.signal, confirmation?.revision)
      if (!result.ok) {
        if (controller.signal.aborted && result.error.code === 'CANCELLED') dialog.current?.close()
        else setError(result.error.message)
      } else if (result.value.state === 'confirmation') {
        if (controller.signal.aborted) dialog.current?.close()
        else setConfirmation(result.value)
      } else dialog.current?.close()
    } catch {
      setError('无法完成编码切换，请重新打开书籍检查。')
    } finally { setOperation(undefined) }
  }
  const canSwitch = selected !== book.sourceEncoding && preview?.ok && preview.value.state === 'available'
  return <>
    <button type="button" className="toolbar-button encoding-trigger" aria-haspopup="dialog" disabled={disabled}
      onClick={() => { choose(book.sourceEncoding); dialog.current?.showModal() }}>
      编码 · {book.sourceEncoding.toUpperCase()}
    </button>
    <dialog ref={dialog} className="encoding-dialog" aria-labelledby="encoding-title"
      onKeyDown={event => event.stopPropagation()} onClose={() => choose(null)}
      onCancel={event => { if (operation) { event.preventDefault(); operation.abort() } }}>
      <h2 id="encoding-title">文本编码</h2>
      <p>当前编码为 {book.sourceEncoding.toUpperCase()}，预览不会更改正文。</p>
      <label className="typography-field">候选编码
        <select disabled={!!operation} value={selected ?? book.sourceEncoding}
          onChange={event => choose(event.target.value as SourceEncoding)}>
          {TXT_ENCODINGS.map(value => <option key={value} value={value}>{value.toUpperCase()}</option>)}
        </select>
      </label>
      {confirmation ? <Impact impact={confirmation.impact} /> : selected && <Preview result={preview} />}
      {operation && <p role="status">正在重建正文、目录和搜索索引…</p>}
      {error && <p role="alert">{error}</p>}
      <div className="encoding-actions">
        <button type="button" className="secondary-button" onClick={() => operation ? operation.abort() : dialog.current?.close()}>
          {operation ? '取消切换' : '取消'}
        </button>
        {canSwitch && <button type="button" className="primary-button" disabled={!!operation} onClick={() => void apply()}>
          {confirmation ? '确认迁移并切换' : '切换到 ' + selected?.toUpperCase()}
        </button>}
      </div>
    </dialog>
  </>
}
