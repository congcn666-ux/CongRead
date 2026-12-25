import { useRef, useState } from 'react'
import { localizeMessage, useLocale, useTr } from '../../i18n'

export function ClearReadingStats({ onCleared }: { onCleared: () => void }) {
  const locale = useLocale()
  const tr = useTr()
  const dialog = useRef<HTMLDialogElement>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function clear() {
    setBusy(true)
    setError('')
    try {
      const response = await window.congRead.stats.clear({ confirmed: true })
      if (!response.ok) return setError(localizeMessage(response.error.message, locale))
      if (!response.value) return setError(tr('统计未清除，请重试。', 'Statistics were not cleared. Please try again.'))
      dialog.current?.close()
      onCleared()
    } catch { setError(tr('未能清除阅读统计，请重试。', 'Unable to clear reading statistics. Please try again.')) }
    finally { setBusy(false) }
  }

  return <>
    <button className="toolbar-button stats-clear" onClick={() => {
      setError('')
      dialog.current?.showModal()
    }}>{tr('清除统计', 'Clear stats')}</button>
    <dialog ref={dialog} className="stats-confirm" aria-labelledby="clear-stats-title" aria-describedby="clear-stats-note"
      onKeyDown={event => event.stopPropagation()} onCancel={event => { if (busy) event.preventDefault() }}>
      <h2 id="clear-stats-title">{tr('清除全部阅读统计？', 'Clear all reading statistics?')}</h2>
      <p id="clear-stats-note">{tr(
        '所有日期的阅读时长、估算字数和连续天数都会清除，无法撤销。书架、阅读进度、书签和批注都会保留。',
        'All reading time, estimated character counts, and streaks will be permanently cleared. Your books, progress, bookmarks, and notes will be kept.',
      )}</p>
      {error && <p role="alert">{error}</p>}
      <div className="theme-dialog-actions">
        <button className="secondary-button" disabled={busy} onClick={() => dialog.current?.close()}>{tr('取消', 'Cancel')}</button>
        <button className="primary-button" disabled={busy} onClick={() => void clear()}>
          {busy ? tr('清除中…', 'Clearing…') : tr('确认清除', 'Confirm clear')}
        </button>
      </div>
    </dialog>
  </>
}
