import { useRef, useState } from 'react'
import type { UpdateCheckResult } from '../../../shared/updates'
import { localizeMessage, useLocale, useTr, type ResolvedLocale } from '../../i18n'
import { showPendingUpdate } from './show-pending'

export function UpdateSettingsDialog() {
  const locale = useLocale()
  const tr = useTr()
  const dialog = useRef<HTMLDialogElement>(null)
  const [enabled, setEnabled] = useState(true)
  const [busy, setBusy] = useState(false)
  const [pending, setPending] = useState(false)
  const [note, setNote] = useState('')

  async function refresh() {
    const [settings, prompt] = await Promise.all([
      window.congRead.updates.settings({ action: 'read' }),
      window.congRead.updates.prompt(),
    ])
    if (settings.ok) setEnabled(settings.value.checkOnStartup)
    else setNote(localizeMessage(settings.error.message, locale))
    const phase = prompt.ok ? prompt.value.status.phase : 'idle'
    setPending(phase === 'awaiting-install' || phase === 'installing')
  }

  async function open() {
    setNote('')
    try { await refresh() } catch { setNote(tr('无法读取更新设置。', 'Unable to read update settings.')) }
    dialog.current?.showModal()
  }

  async function save(checkOnStartup: boolean) {
    setBusy(true)
    setNote('')
    setEnabled(checkOnStartup)
    try {
      const response = await window.congRead.updates.settings({ action: 'save', checkOnStartup })
      if (!response.ok) {
        setEnabled(!checkOnStartup)
        setNote(localizeMessage(response.error.message, locale))
      }
    } catch {
      setEnabled(!checkOnStartup)
      setNote(tr('更新设置没有影响当前阅读。', 'Update settings could not be saved. Your reading is unaffected.'))
    } finally {
      setBusy(false)
    }
  }

  async function checkNow() {
    setBusy(true)
    setNote('')
    try {
      const response = await window.congRead.updates.check({ initiatedBy: 'user' })
      if (!response.ok) return setNote(localizeMessage(response.error.message, locale))
      setNote(describe(response.value, locale))
    } catch {
      setNote(tr('更新检查没有影响当前阅读。', 'Update check failed. Your reading is unaffected.'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <button className="secondary-button" type="button" onClick={() => void open()}>{tr('检查更新', 'Updates')}</button>
      <dialog ref={dialog} className="theme-dialog update-prompt" aria-labelledby="update-settings-title">
        <h2 id="update-settings-title">{tr('应用更新', 'App Updates')}</h2>
        <label>
          <input type="checkbox" checked={enabled} disabled={busy} onChange={event => void save(event.target.checked)} />
          {tr('启动后检查更新', 'Check for updates on startup')}
        </label>
        {note && <p role="status">{note}</p>}
        {pending && <button className="secondary-button" type="button" onClick={() => { showPendingUpdate(); dialog.current?.close() }}>
          {tr('继续安装', 'Continue install')}
        </button>}
        <div className="theme-dialog-actions">
          <button className="primary-button" type="button" disabled={busy} onClick={() => void checkNow()}>
            {tr('立即检查', 'Check now')}
          </button>
          <button className="secondary-button" type="button" onClick={() => dialog.current?.close()}>
            {tr('关闭', 'Close')}
          </button>
        </div>
      </dialog>
    </>
  )
}

function describe(result: UpdateCheckResult, locale: ResolvedLocale): string {
  if (result.state === 'available' && result.release) {
    return locale === 'en'
      ? `Version ${result.release.version} available. ${result.release.summary}`
      : `发现版本 ${result.release.version}。${result.release.summary}`
  }
  if (result.state === 'current') return locale === 'en' ? 'You are up to date.' : '当前已是最新版本。'
  if (result.state === 'disabled') return locale === 'en' ? 'Update checks are disabled in this build.' : '当前环境不检查更新。'
  return locale === 'en' ? 'Update check did not complete. Please try again.' : '更新检查没有完成，可以再试。'
}
