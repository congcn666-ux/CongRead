import { useEffect, useRef, useState } from 'react'
import type { UpdatePromptSnapshot, UpdateRelease } from '../../../shared/updates'

function formatUpdateBytes(value: number): string {
  const units = ['字节', 'KB', 'MB', 'GB']
  let size = value
  let unit = 0
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024
    unit += 1
  }
  const shown = unit === 0 || Number.isInteger(size) ? String(Math.trunc(size)) : size.toFixed(1)
  return `${shown} ${units[unit]}`
}

export function UpdatePromptDialog() {
  const dialog = useRef<HTMLDialogElement>(null)
  const revision = useRef(0)
  const [snapshot, setSnapshot] = useState<UpdatePromptSnapshot | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  function apply(next: UpdatePromptSnapshot) {
    if (next.revision < revision.current) return
    revision.current = next.revision
    setSnapshot(next)
    if (next.status.phase !== 'awaiting-download') setError('')
  }

  useEffect(() => {
    const updates = window.congRead.updates
    const unsubscribe = updates.subscribe(apply)
    void updates.prompt().then(response => {
      if (response.ok) apply(response.value)
    }).catch(() => undefined)
    return unsubscribe
  }, [])

  const release: UpdateRelease | null = snapshot?.status.phase === 'awaiting-download' ? snapshot.release : null
  useEffect(() => {
    const element = dialog.current
    if (!element) return
    if (release && !element.open) element.showModal()
    if (!release && element.open) element.close()
  }, [release])

  async function choose(action: 'confirm' | 'cancel') {
    setBusy(true)
    setError('')
    try {
      const response = await window.congRead.updates.decide({ action })
      if (!response.ok) return setError(response.error.message)
      apply(response.value)
    } catch {
      setError('更新确认没有影响当前阅读。')
    } finally {
      setBusy(false)
    }
  }

  return (
    <dialog ref={dialog} className="theme-dialog update-prompt" aria-labelledby="update-prompt-title"
      aria-describedby="update-prompt-note" onKeyDown={event => event.stopPropagation()}
      onCancel={event => { event.preventDefault(); if (!busy) void choose('cancel') }}>
      {release && <>
        <h2 id="update-prompt-title">发现版本 {release.version}</h2>
        <p id="update-prompt-note">{release.summary}</p>
        <p>下载大小 {formatUpdateBytes(release.bytes)}</p>
        {snapshot?.consented && <p>已确认下载。安装包尚未开始传输，可以取消。</p>}
        {error && <p role="alert">{error}</p>}
        <div className="theme-dialog-actions">
          <button className="secondary-button" disabled={busy} onClick={() => void choose('cancel')}>取消</button>
          {!snapshot?.consented &&
            <button className="primary-button" disabled={busy} onClick={() => void choose('confirm')}>下载更新</button>}
        </div>
      </>}
    </dialog>
  )
}
