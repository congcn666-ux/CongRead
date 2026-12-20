import { supportsReflowReadingMode, type Book, type ReadingMode } from '../../../shared/models'
import { EncodingPicker, type SwitchEncoding } from './EncodingPicker'
import { useLayoutEffect, useRef, useState } from 'react'
import { READER_TEXT_ALIGNMENTS, READER_TYPOGRAPHY_LIMITS, type ReaderTypography } from '../../../shared/reader-typography'
import { defaultTypographyDraft, type resolveTypographyDraft, type TypographyDraft } from './typography-draft'

const numericFields = [
  { field: 'fontSize', label: '字号', unit: 'px', step: 1 },
  { field: 'lineHeight', label: '行高', unit: '倍', step: 0.1 },
  { field: 'paragraphSpacing', label: '段距', unit: 'em', step: 0.1 },
  { field: 'contentWidth', label: '正文宽度', unit: 'px', step: 1 },
] as const

interface TypographyPanelProps {
  book: Book
  onSwitchEncoding: SwitchEncoding
  saved: ReaderTypography
  draft: TypographyDraft
  resolved: ReturnType<typeof resolveTypographyDraft>
  readingMode?: ReadingMode
  savingReadingMode?: boolean
  scope?: 'global' | 'book'
  hasBookOverride?: boolean
  onScopeChange?(scope: 'global' | 'book'): void
  onResetBookOverride?(): Promise<string | null>
  onChangeReadingMode?(mode: ReadingMode): Promise<string | null>
  onChange(draft: TypographyDraft): void
  onPreview(enabled: boolean): void
  onSave(update: Partial<ReaderTypography>): Promise<string | null>
  onClose(): void
}

export function TypographyPanel({
  book, saved, draft, resolved, readingMode = 'scroll', savingReadingMode = false,
  scope = 'global', hasBookOverride = false, onScopeChange, onResetBookOverride,
  onChangeReadingMode, onChange, onPreview, onSave, onClose, onSwitchEncoding,
}: TypographyPanelProps) {
  const fontInput = useRef<HTMLInputElement>(null)
  const form = useRef<HTMLFormElement>(null)
  const saveButton = useRef<HTMLButtonElement>(null)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [modeError, setModeError] = useState<string | null>(null)
  const canReflow = supportsReflowReadingMode(book.format)
  const canSave = !saving && !resolved.invalid.length && Object.keys(resolved.changes).length > 0

  useLayoutEffect(() => { fontInput.current?.focus({ preventScroll: true }) }, [])

  const change = (next: TypographyDraft) => {
    setSaveError(null)
    onChange(next)
    onPreview(true)
  }

  const save = async () => {
    if (!canSave) return
    saveButton.current?.focus({ preventScroll: true })
    setSaving(true)
    setSaveError(null)
    onPreview(true)
    const error = await onSave(resolved.changes)
    if (!form.current) return
    setSaving(false)
    if (error === null) onClose()
    else {
      setSaveError(error)
      onPreview(false)
    }
  }

  return <aside id="reader-typography" className="book-search-panel typography-panel" role="region" aria-labelledby="typography-heading"
    onKeyDown={(event) => {
      if (event.key === 'Escape') { event.stopPropagation(); onClose() }
    }}>
    <div className="book-search-heading">
      <h2 id="typography-heading">正文排版</h2>
      {book.format !== 'epub' && <EncodingPicker key={book.id} book={book} disabled={saving} onSwitch={onSwitchEncoding} />}
      <button className="toolbar-button" type="button" aria-label="关闭排版设置" onClick={onClose}>×</button>
    </div>
    {onScopeChange && (
      <div className="typography-scope">
        <div className="reading-mode-row">
          <span className="reading-mode-label" id="typography-scope-heading">作用范围</span>
          <div className="reading-mode-group" role="radiogroup" aria-labelledby="typography-scope-heading">
            {([
              ['global', '全局默认'],
              ['book', '仅本书'],
            ] as const).map(([value, label]) => (
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={scope === value}
                disabled={saving || savingReadingMode}
                onClick={() => {
                  if (scope === value) return
                  setSaveError(null)
                  setModeError(null)
                  onScopeChange(value)
                }}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        {hasBookOverride && onResetBookOverride && (
          <div className="typography-override-bar">
            <span role="status">本书已使用独立偏好，优先于全局默认。</span>
            <button
              type="button"
              className="toolbar-button"
              disabled={saving || savingReadingMode}
              onClick={async () => {
                setSaveError(null)
                setModeError(null)
                const nextError = await onResetBookOverride()
                if (form.current && nextError) setSaveError(nextError)
              }}
            >
              恢复继承全局
            </button>
          </div>
        )}
      </div>
    )}
    <form ref={form} className="typography-form" noValidate aria-busy={saving}
      onSubmit={(event) => { event.preventDefault(); void save() }}>
      <fieldset disabled={saving}>
        <label className="typography-field">
          字体
          <input ref={fontInput} type="text" value={draft.fontFamily ?? saved.fontFamily ?? ''}
            maxLength={READER_TYPOGRAPHY_LIMITS.fontFamily.maxLength} placeholder="留空使用默认字体"
            onChange={(event) => change({ ...draft, fontFamily: event.currentTarget.value })} />
        </label>
        <div className="typography-numbers">
          {numericFields.map(({ field, label, unit, step }) => {
            const { min, max } = READER_TYPOGRAPHY_LIMITS[field]
            const invalid = resolved.invalid.includes(field)
            const hint = 'typography-range-' + field
            return <div className="typography-field" key={field}>
              <label htmlFor={field}>{label}</label>
              <input id={field} type="number" min={min} max={max} step={step} value={draft[field] ?? saved[field]}
                aria-invalid={invalid || undefined} aria-describedby={hint}
                onChange={(event) => change({ ...draft, [field]: event.currentTarget.value })} />
              <span id={hint} className="typography-range" aria-live="polite">
                {invalid ? '请输入 ' : ''}{min}–{max} {unit}{step === 1 ? ' 整数' : ''}
              </span>
            </div>
          })}
        </div>
        <label className="typography-field">
          对齐方式
          <select value={draft.textAlign ?? saved.textAlign}
            onChange={(event) => change({ ...draft, textAlign: event.currentTarget.value })}>
            {READER_TEXT_ALIGNMENTS.map((alignment) => <option key={alignment} value={alignment}>
              {alignment === 'left' ? '左对齐' : '两端对齐'}
            </option>)}
          </select>
        </label>
      </fieldset>
      {saveError && <p className="typography-error" role="alert">{saveError}</p>}
      <div className="typography-actions">
        <button className="secondary-button" type="button" disabled={saving}
          onClick={() => change(defaultTypographyDraft())}>恢复默认</button>
        <button className="primary-button" ref={saveButton} type="submit" aria-disabled={!canSave}>
          {saving ? '保存中…' : saveError ? '重试保存' : '保存'}
        </button>
      </div>
    </form>
    <div className="reading-mode-section">
      <div className="reading-mode-row">
        <span className="reading-mode-label" id="reading-mode-heading">阅读模式</span>
        {canReflow ? (
          <div className="reading-mode-group" role="radiogroup" aria-labelledby="reading-mode-heading" aria-disabled={savingReadingMode || undefined}>
            {(['scroll', 'paged'] as const).map(mode => (
              <button
                key={mode}
                type="button"
                role="radio"
                aria-checked={readingMode === mode}
                disabled={savingReadingMode || !onChangeReadingMode}
                onClick={async () => {
                  if (!onChangeReadingMode || readingMode === mode) return
                  setModeError(null)
                  const nextError = await onChangeReadingMode(mode)
                  if (form.current && nextError) setModeError(nextError)
                }}
              >
                {mode === 'scroll' ? '纵向滚动' : '左右分页'}
              </button>
            ))}
          </div>
        ) : (
          <span className="reading-mode-fixed" role="status">固定页面（不参与重排）</span>
        )}
      </div>
      {modeError && <p className="typography-error" role="alert">{modeError}</p>}
    </div>
  </aside>
}
