import { useState, type RefObject } from 'react'
import { DEFAULT_THEME_MODE, type ThemeMode } from '../../shared/models'
import { useAppStore } from '../stores/app-store'

const DIALOG_ID = 'reader-theme-settings'
const options: readonly { mode: ThemeMode; label: string }[] = [
  { mode: 'system', label: '跟随系统' },
  { mode: 'light', label: '浅色' },
  { mode: 'sepia', label: '护眼' },
  { mode: 'dark', label: '深色' },
]

export function ThemeButton({ className, disabled, onOpen }: {
  className: string
  disabled?: boolean
  onOpen(): void
}) {
  return <button type="button" className={className} aria-haspopup="dialog" aria-controls={DIALOG_ID}
    disabled={disabled} onClick={onOpen}>主题</button>
}

export function ThemeDialog({ dialogRef }: { dialogRef: RefObject<HTMLDialogElement | null> }) {
  const themeMode = useAppStore((state) => state.themeMode)
  const savingTheme = useAppStore((state) => state.savingTheme)
  const setThemeMode = useAppStore((state) => state.setThemeMode)
  const [failure, setFailure] = useState<{ mode: ThemeMode; message: string } | null>(null)

  async function choose(mode: ThemeMode) {
    if (savingTheme) return
    setFailure(null)
    const error = await setThemeMode(mode)
    if (error !== null) setFailure({ mode, message: error })
  }

  return (
    <dialog ref={dialogRef} id={DIALOG_ID} className="theme-dialog" aria-labelledby="reader-theme-heading">
      <h2 id="reader-theme-heading">阅读主题</h2>
      <fieldset className="theme-options" aria-label="主题模式" aria-disabled={savingTheme || undefined}>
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
          <p role="alert">{failure.message}</p>
          <button className="secondary-button" type="button" onClick={() => void choose(failure.mode)}>重试</button>
        </div>
      )}
      <div className="theme-dialog-actions">
        <button className="secondary-button" type="button" disabled={savingTheme || themeMode === DEFAULT_THEME_MODE}
          onClick={() => void choose(DEFAULT_THEME_MODE)}>恢复默认</button>
        <button className="secondary-button" type="button" onClick={() => dialogRef.current?.close()}>关闭</button>
      </div>
    </dialog>
  )
}
