import { useRef, useState } from 'react'
import type { UpdateCheckResult } from '../../../shared/updates'
import { showPendingUpdate } from './show-pending'

export function UpdateSettingsDialog() {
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
    else setNote(settings.error.message)
    const phase = prompt.ok ? prompt.value.status.phase : 'idle'
    setPending(phase === 'awaiting-install' || phase === 'installing')
  }

  async function open() {
    setNote('')
    try { await refresh() } catch { setNote('无法读取更新设置。') }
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
        setNote(response.error.message)
      }
    } catch {
      setEnabled(!checkOnStartup)
      setNote('更新设置没有影响当前阅读。')
    } finally {
      setBusy(false)
    }
  }

  async function checkNow() {
    setBusy(true)
    setNote('')
    try {
      const response = await window.congRead.updates.check({ initiatedBy: 'user' })
      if (!response.ok) return setNote(response.error.message)
      setNote(describe(response.value))
    } catch {
      setNote('更新检查没有影响当前阅读。')
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <button className="secondary-button" type="button" onClick={() => void open()}>检查更新</button>
      <dialog ref={dialog} className="theme-dialog update-prompt" aria-labelledby="update-settings-title">
        <h2 id="update-settings-title">应用更新</h2>
        <label>
          <input type="checkbox" checked={enabled} disabled={busy} onChange={event => void save(event.target.checked)} />
          启动后检查更新
        </label>
        {note && <p role="status">{note}</p>}
        {pending && <button className="secondary-button" type="button" onClick={() => { showPendingUpdate(); dialog.current?.close() }}>继续安装</button>}
        <div className="theme-dialog-actions">
          <button className="primary-button" type="button" disabled={busy} onClick={() => void checkNow()}>立即检查</button>
          <button className="secondary-button" type="button" onClick={() => dialog.current?.close()}>关闭</button>
        </div>
      </dialog>
    </>
  )
}

function describe(result: UpdateCheckResult): string {
  if (result.state === 'available' && result.release) return `发现版本 ${result.release.version}。${result.release.summary}`
  if (result.state === 'current') return '当前已是最新版本。'
  if (result.state === 'disabled') return '当前环境不检查更新。'
  return '更新检查没有完成，可以再试。'
}
