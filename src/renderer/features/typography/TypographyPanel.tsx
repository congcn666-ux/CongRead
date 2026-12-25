import { supportsReflowReadingMode, type Book, type ReadingMode } from '../../../shared/models'
import { EncodingPicker, type SwitchEncoding } from './EncodingPicker'
import { useLayoutEffect, useRef, useState } from 'react'
import { READER_TEXT_ALIGNMENTS, READER_TYPOGRAPHY_LIMITS, type ReaderTypography } from '../../../shared/reader-typography'
import { localizeMessage, useLocale, useTr } from '../../i18n'
import { defaultTypographyDraft, type resolveTypographyDraft, type TypographyDraft } from './typography-draft'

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
  const locale = useLocale()
  const tr = useTr()
  const numericFields = [
    { field: 'fontSize', label: tr('字号', 'Font size'), unit: 'px', step: 1 },
    { field: 'lineHeight', label: tr('行高', 'Line height'), unit: tr('倍', '×'), step: 0.1 },
    { field: 'paragraphSpacing', label: tr('段距', 'Paragraph gap'), unit: 'em', step: 0.1 },
    { field: 'contentWidth', label: tr('正文宽度', 'Content width'), unit: 'px', step: 1 },
  ] as const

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
      setSaveError(localizeMessage(error, locale))
      onPreview(false)
    }
  }

  return <aside id="reader-typography" className="book-search-panel typography-panel" role="region" aria-labelledby="typography-heading"
    onKeyDown={(event) => {
      if (event.key === 'Escape') { event.stopPropagation(); onClose() }
    }}>
    <div className="book-search-heading">
      <h2 id="typography-heading">{tr('正文排版', 'Typography')}</h2>
      {book.format !== 'epub' && <EncodingPicker key={book.id} book={book} disabled={saving} onSwitch={onSwitchEncoding} />}
      <button className="toolbar-button" type="button" aria-label={tr('关闭排版设置', 'Close typography settings')} onClick={onClose}>×</button>
    </div>
    {onScopeChange && (
      <div className="typography-scope">
        <div className="reading-mode-row">
          <span className="reading-mode-label" id="typography-scope-heading">{tr('作用范围', 'Scope')}</span>
          <div className="reading-mode-group" role="radiogroup" aria-labelledby="typography-scope-heading">
            {([
              ['global', tr('全局默认', 'Global default')],
              ['book', tr('仅本书', 'This book only')],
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
            <span role="status">{tr('本书已使用独立偏好，优先于全局默认。', 'This book overrides global defaults.')}</span>
            <button
              type="button"
              className="toolbar-button"
              disabled={saving || savingReadingMode}
              onClick={async () => {
                setSaveError(null)
                setModeError(null)
                const nextError = await onResetBookOverride()
                if (form.current && nextError) setSaveError(localizeMessage(nextError, locale))
              }}
            >
              {tr('恢复继承全局', 'Reset to global')}
            </button>
          </div>
        )}
      </div>
    )}
    <form ref={form} className="typography-form" noValidate aria-busy={saving}
      onSubmit={(event) => { event.preventDefault(); void save() }}>
      <fieldset disabled={saving}>
        <label className="typography-field">
          {tr('字体', 'Font family')}
          <input ref={fontInput} type="text" value={draft.fontFamily ?? saved.fontFamily ?? ''}
            maxLength={READER_TYPOGRAPHY_LIMITS.fontFamily.maxLength} placeholder={tr('留空使用默认字体', 'Leave blank for default font')}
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
                {locale === 'en'
                  ? `${invalid ? 'Enter ' : ''}${min}–${max} ${unit}${step === 1 ? ' (integer)' : ''}`
                  : `${invalid ? '请输入 ' : ''}${min}–${max} ${unit}${step === 1 ? ' 整数' : ''}`}
              </span>
            </div>
          })}
        </div>
        <label className="typography-field">
          {tr('对齐方式', 'Text alignment')}
          <select value={draft.textAlign ?? saved.textAlign}
            onChange={(event) => change({ ...draft, textAlign: event.currentTarget.value })}>
            {READER_TEXT_ALIGNMENTS.map((alignment) => <option key={alignment} value={alignment}>
              {alignment === 'left' ? tr('左对齐', 'Left') : tr('两端对齐', 'Justify')}
            </option>)}
          </select>
        </label>
      </fieldset>
      {saveError && <p className="typography-error" role="alert">{saveError}</p>}
      <div className="typography-actions">
        <button className="secondary-button" type="button" disabled={saving}
          onClick={() => change(defaultTypographyDraft())}>{tr('恢复默认', 'Reset')}</button>
        <button className="primary-button" ref={saveButton} type="submit" aria-disabled={!canSave}>
          {saving ? tr('保存中…', 'Saving…') : saveError ? tr('重试保存', 'Retry save') : tr('保存', 'Save')}
        </button>
      </div>
    </form>
    <div className="reading-mode-section">
      <div className="reading-mode-row">
        <span className="reading-mode-label" id="reading-mode-heading">{tr('阅读模式', 'Reading mode')}</span>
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
                  if (form.current && nextError) setModeError(localizeMessage(nextError, locale))
                }}
              >
                {mode === 'scroll' ? tr('纵向滚动', 'Scroll') : tr('左右分页', 'Paged')}
              </button>
            ))}
          </div>
        ) : (
          <span className="reading-mode-fixed" role="status">{tr('固定页面（不参与重排）', 'Fixed layout (non-reflowable)')}</span>
        )}
      </div>
      {modeError && <p className="typography-error" role="alert">{modeError}</p>}
    </div>
  </aside>
}
