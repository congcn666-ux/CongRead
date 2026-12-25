import { useState, type RefObject } from 'react'
import { DEFAULT_LANGUAGE_MODE, type LanguageMode } from '../../shared/models'
import { getResolvedSystemLocale, localizeMessage, useLocale, useTr } from '../i18n'
import { useAppStore } from '../stores/app-store'

const DIALOG_ID = 'app-language-settings'

export function LanguageButton({ className, disabled, onOpen }: {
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
      {tr('语言', 'Language')}
    </button>
  )
}

export function LanguageDialog({ dialogRef }: { dialogRef: RefObject<HTMLDialogElement | null> }) {
  const locale = useLocale()
  const tr = useTr()
  const language = useAppStore((state) => state.language)
  const savingLanguage = useAppStore((state) => state.savingLanguage)
  const setLanguage = useAppStore((state) => state.setLanguage)
  const [failure, setFailure] = useState<{ mode: LanguageMode; message: string } | null>(null)
  const detected = getResolvedSystemLocale()

  const options: readonly { mode: LanguageMode; badge: string; label: string; detail: string }[] = [
    {
      mode: 'system',
      badge: 'Auto',
      label: tr('跟随系统', 'Follow system'),
      detail: detected === 'zh-CN'
        ? tr('当前系统：简体中文', 'System detected: Simplified Chinese')
        : tr('当前系统：English', 'System detected: English'),
    },
    {
      mode: 'zh-CN',
      badge: '中',
      label: '简体中文',
      detail: tr('中文界面', 'Simplified Chinese'),
    },
    {
      mode: 'en',
      badge: 'En',
      label: 'English',
      detail: tr('英文界面', 'English interface'),
    },
  ]

  async function choose(mode: LanguageMode) {
    if (savingLanguage) return
    setFailure(null)
    const error = await setLanguage(mode)
    if (error !== null) setFailure({ mode, message: error })
  }

  return (
    <dialog
      ref={dialogRef}
      id={DIALOG_ID}
      className="theme-dialog language-dialog"
      aria-labelledby="app-language-heading"
    >
      <h2 id="app-language-heading">{tr('界面语言', 'Language')}</h2>
      <fieldset className="language-options" aria-label={tr('语言选项', 'Interface language')} aria-disabled={savingLanguage || undefined}>
        {options.map(({ mode, badge, label, detail }) => (
          <label key={mode} className="theme-option language-option">
            <input
              type="radio"
              name="app-language"
              checked={language === mode}
              onChange={() => void choose(mode)}
            />
            <span className="language-badge" aria-hidden="true">{badge}</span>
            <span className="language-option-copy">
              <span className="theme-option-label">{label}</span>
              <span className="language-option-detail">{detail}</span>
            </span>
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
        <button
          className="secondary-button"
          type="button"
          disabled={savingLanguage || language === DEFAULT_LANGUAGE_MODE}
          onClick={() => void choose(DEFAULT_LANGUAGE_MODE)}
        >
          {tr('恢复默认', 'Reset')}
        </button>
        <button className="secondary-button" type="button" onClick={() => dialogRef.current?.close()}>
          {tr('关闭', 'Close')}
        </button>
      </div>
    </dialog>
  )
}
