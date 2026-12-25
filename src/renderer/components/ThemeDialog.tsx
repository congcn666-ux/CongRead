import { useState, type RefObject } from 'react'
import { DEFAULT_THEME_MODE, type ThemeMode } from '../../shared/models'
import { localizeMessage, useLocale, useTr } from '../i18n'
import { useAppStore } from '../stores/app-store'

const DIALOG_ID = 'reader-theme-settings'

export function ThemeButton({ className, disabled, onOpen }: {
  className: string
  disabled?: boolean
  onOpen(): void
}) {
  const tr = useTr()
  return (
    <button
      type="button"
      className={className}
      aria-haspopup="dialog"
      aria-controls={DIALOG_ID}
      disabled={disabled}
      onClick={onOpen}
    >
      {tr('主题', 'Theme')}
    </button>
  )
}

export function ThemeDialog({ dialogRef, onOpenLanguage }: {
  dialogRef: RefObject<HTMLDialogElement | null>
  onOpenLanguage?: () => void
}) {
  const locale = useLocale()
  const tr = useTr()
  const themeMode = useAppStore((state) => state.themeMode)
  const savingTheme = useAppStore((state) => state.savingTheme)
  const setThemeMode = useAppStore((state) => state.setThemeMode)
  const [failure, setFailure] = useState<{ mode: ThemeMode; message: string } | null>(null)

  const options: readonly { mode: ThemeMode; label: string }[] = [
    { mode: 'system', label: tr('跟随系统', 'Follow system') },
    { mode: 'light', label: tr('浅色', 'Light') },
    { mode: 'sepia', label: tr('护眼', 'Sepia') },
    { mode: 'dark', label: tr('深色', 'Dark') },
  ]

  async function choose(mode: ThemeMode) {
    if (savingTheme) return
    setFailure(null)
    const error = await setThemeMode(mode)
    if (error !== null) setFailure({ mode, message: error })
  }

  return (
    <dialog ref={dialogRef} id={DIALOG_ID} className="theme-dialog" aria-labelledby="reader-theme-heading">
      <h2 id="reader-theme-heading">{tr('阅读主题', 'Reading Theme')}</h2>
      <fieldset className="theme-options" aria-label={tr('主题模式', 'Theme mode')} aria-disabled={savingTheme || undefined}>
        {options.map(({ mode, label }) => (
          <label key={mode} className="theme-option" data-theme-preview={mode}>
            <input type="radio" name="reader-theme" checked={themeMode === mode}
              onChange={() => void choose(mode)} />
            <span className="theme-swatch" aria-hidden="true" />
            <span className="theme-option-label">{label}</span>
          </label>
        ))}
      </fieldset>
      {failure && (
        <div className="theme-dialog-error">
          <p role="alert">{localizeMessage(failure.message, locale)}</p>
          <button className="secondary-button" type="button" onClick={() => void choose(failure.mode)}>
            {tr('重试', 'Retry')}
          </button>
        </div>
      )}
      <div className="theme-dialog-actions">
        {onOpenLanguage && (
          <button
            className="toolbar-button theme-dialog-language-link"
            type="button"
            onClick={() => {
              dialogRef.current?.close()
              onOpenLanguage()
            }}
          >
            {tr('界面语言', 'Language')}
          </button>
        )}
        <button className="secondary-button" type="button" disabled={savingTheme || themeMode === DEFAULT_THEME_MODE}
          onClick={() => void choose(DEFAULT_THEME_MODE)}>{tr('恢复默认', 'Reset')}</button>
        <button className="secondary-button" type="button" onClick={() => dialogRef.current?.close()}>
          {tr('关闭', 'Close')}
        </button>
      </div>
    </dialog>
  )
}
