import { useEffect, useRef, useState } from 'react'
import type { EncodingPreview, EncodingImpact, EncodingSwitchResult } from '../../../shared/encoding'
import { TXT_ENCODINGS, type Book, type Result, type SourceEncoding } from '../../../shared/models'
import { localizeMessage, useLocale, useTr } from '../../i18n'

export type SwitchEncoding = (encoding: SourceEncoding, signal: AbortSignal, revision?: string) => Promise<Result<EncodingSwitchResult>>

function Impact({ impact }: { impact: EncodingImpact }) {
  const locale = useLocale()
  const tr = useTr()
  const details = locale === 'en'
    ? [
        impact.found && `${impact.found} matched`,
        impact.lowConfidence && `${impact.lowConfidence} low confidence`,
        impact.ambiguous && `${impact.ambiguous} ambiguous`,
        impact.missing && `${impact.missing} unmatched`,
      ].filter(Boolean)
    : [
        impact.found && `已匹配 ${impact.found} 处`,
        impact.lowConfidence && `其中 ${impact.lowConfidence} 处把握较低`,
        impact.ambiguous && `多处匹配 ${impact.ambiguous} 处`,
        impact.missing && `未找到 ${impact.missing} 处`,
      ].filter(Boolean)
  return <section className="encoding-impact" role="alert">
    <strong>{tr('请确认阅读位置的变化', 'Confirm reading position changes')}</strong>
    <p>{details.join(locale === 'en' ? ', ' : '，')}{locale === 'en' ? '.' : '。'}</p>
    {impact.lowConfidence > 0 && <p>{tr('部分引文与上下文不完全一致，迁移后的位置可能有偏差。', 'Some quotes only partially match the new text; relocated positions may shift slightly.')}</p>}
    {impact.progress === 'reset' && <p>{tr('无法确定原阅读位置，将从书首开始。', 'Previous reading position could not be matched and will reset to the beginning.')}</p>}
    {impact.ambiguous + impact.missing > (impact.progress === 'reset' ? 1 : 0) &&
      <p>{tr('无法定位的书签和批注会保留，暂时不能跳转。', 'Unmatched bookmarks and notes will be preserved without jump links.')}</p>}
  </section>
}

function Preview({ result }: { result?: Result<EncodingPreview> }) {
  const locale = useLocale()
  const tr = useTr()
  const unavailable = {
    missing: tr('这本书缺少原始文件，无法重新解码。仍可继续阅读当前正文。', 'Original source bytes are missing. You can keep reading the current text, but encoding cannot be switched.'),
    mismatch: tr('原始文件与书库正文不匹配，无法重新解码。当前正文已保留。', 'Source file no longer matches library text. Current text is preserved.'),
    invalid: tr('无法读取原始副本，无法重新解码。当前正文已保留。', 'Unable to read original copy. Current text is preserved.'),
  }
  if (!result) return <p role="status">{tr('正在读取原始文件…', 'Reading source file…')}</p>
  if (!result.ok) return <p role="alert">{result.error.code === 'DECODE_FAILED'
    ? tr('此编码无法解码正文，请尝试其他编码。', 'This encoding cannot decode the text. Try another encoding.')
    : localizeMessage(result.error.message, locale)}</p>
  const preview = result.value
  if (preview.state !== 'available') return <p role="status">{unavailable[preview.state]}</p>
  return <>
    <p role="status">{preview.truncated ? tr('仅预览正文开头', 'Showing start of book only') : tr('正文预览', 'Text preview')}</p>
    <div className="encoding-text" role="region" aria-label={tr('正文预览', 'Text preview')} tabIndex={0}>{preview.text}</div>
  </>
}

export function EncodingPicker({ book, disabled, onSwitch }: { book: Book, disabled: boolean, onSwitch: SwitchEncoding }) {
  const locale = useLocale()
  const tr = useTr()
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
        else setError(localizeMessage(result.error.message, locale))
      } else if (result.value.state === 'confirmation') {
        if (controller.signal.aborted) dialog.current?.close()
        else setConfirmation(result.value)
      } else dialog.current?.close()
    } catch {
      setError(tr('无法完成编码切换，请重新打开书籍检查。', 'Unable to switch encoding. Reopen the book to verify.'))
    } finally { setOperation(undefined) }
  }
  const canSwitch = selected !== book.sourceEncoding && preview?.ok && preview.value.state === 'available'
  return <>
    <button type="button" className="toolbar-button encoding-trigger" aria-haspopup="dialog" disabled={disabled}
      onClick={() => { choose(book.sourceEncoding); dialog.current?.showModal() }}>
      {tr('编码', 'Encoding')} · {book.sourceEncoding.toUpperCase()}
    </button>
    <dialog ref={dialog} className="encoding-dialog" aria-labelledby="encoding-title"
      onKeyDown={event => event.stopPropagation()} onClose={() => choose(null)}
      onCancel={event => { if (operation) { event.preventDefault(); operation.abort() } }}>
      <h2 id="encoding-title">{tr('文本编码', 'Text Encoding')}</h2>
      <p>{locale === 'en'
        ? `Current encoding: ${book.sourceEncoding.toUpperCase()}. Previewing does not alter the book.`
        : `当前编码为 ${book.sourceEncoding.toUpperCase()}，预览不会更改正文。`}</p>
      <label className="typography-field">{tr('候选编码', 'Encoding')}
        <select disabled={!!operation} value={selected ?? book.sourceEncoding}
          onChange={event => choose(event.target.value as SourceEncoding)}>
          {TXT_ENCODINGS.map(value => <option key={value} value={value}>{value.toUpperCase()}</option>)}
        </select>
      </label>
      {confirmation ? <Impact impact={confirmation.impact} /> : selected && <Preview result={preview} />}
      {operation && <p role="status">{tr('正在重建正文、目录和搜索索引…', 'Rebuilding text, table of contents, and search index…')}</p>}
      {error && <p role="alert">{error}</p>}
      <div className="encoding-actions">
        <button type="button" className="secondary-button" onClick={() => operation ? operation.abort() : dialog.current?.close()}>
          {operation ? tr('取消切换', 'Cancel switch') : tr('取消', 'Cancel')}
        </button>
        {canSwitch && <button type="button" className="primary-button" disabled={!!operation} onClick={() => void apply()}>
          {confirmation ? tr('确认迁移并切换', 'Confirm & switch') : (locale === 'en' ? `Switch to ${selected?.toUpperCase()}` : '切换到 ' + selected?.toUpperCase())}
        </button>}
      </div>
    </dialog>
  </>
}
