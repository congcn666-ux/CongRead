import { useRef, useState } from 'react'

export function ClearReadingStats({ onCleared }: { onCleared: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function clear() {
    setBusy(true)
    setError('')
    try {
      const response = await window.congRead.stats.clear({ confirmed: true })
      if (!response.ok) return setError(response.error.message)
      if (!response.value) return setError('统计未清除，请重试。')
      dialog.current?.close()
      onCleared()
    } catch { setError('未能清除阅读统计，请重试。') }
    finally { setBusy(false) }
  }

  return <>
    <button className="toolbar-button stats-clear" onClick={() => {
      setError('')
      dialog.current?.showModal()
    }}>清除统计</button>
    <dialog ref={dialog} className="stats-confirm" aria-labelledby="clear-stats-title" aria-describedby="clear-stats-note"
      onKeyDown={event => event.stopPropagation()} onCancel={event => { if (busy) event.preventDefault() }}>
      <h2 id="clear-stats-title">清除全部阅读统计？</h2>
      <p id="clear-stats-note">所有日期的阅读时长、估算字数和连续天数都会清除，无法撤销。书架、阅读进度、书签和批注都会保留。</p>
      {error && <p role="alert">{error}</p>}
      <div className="theme-dialog-actions">
        <button className="secondary-button" disabled={busy} onClick={() => dialog.current?.close()}>取消</button>
        <button className="primary-button" disabled={busy} onClick={() => void clear()}>{busy ? '清除中…' : '确认清除'}</button>
      </div>
    </dialog>
  </>
}
