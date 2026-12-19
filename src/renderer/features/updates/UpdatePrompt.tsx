import { useEffect, useRef, useState } from 'react'
import type { UpdatePromptSnapshot, UpdateRelease } from '../../../shared/updates'
import { onShowPendingUpdate } from './show-pending'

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
  const [laterRevision, setLaterRevision] = useState<number | null>(null)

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

  const phase = snapshot?.status.phase
  const release: UpdateRelease | null = snapshot?.release ?? null
  const deferred = laterRevision !== null && (phase === 'awaiting-install' || phase === 'installing')
  const visible = !deferred && (phase === 'awaiting-download' || phase === 'downloading' || phase === 'awaiting-install' || phase === 'installing' || phase === 'failed')
  useEffect(() => {
    if (phase !== 'awaiting-install' && phase !== 'installing') setLaterRevision(null)
  }, [phase])
  useEffect(() => onShowPendingUpdate(() => setLaterRevision(null)), [])
  useEffect(() => {
    const element = dialog.current
    if (!element) return
    if (visible && !element.open) element.showModal()
    if (!visible && element.open) element.close()
  }, [visible])

  async function retry() {
    setBusy(true)
    setError('')
    try {
      const response = await window.congRead.updates.check({ initiatedBy: 'user' })
      if (!response.ok) return setError(response.error.message)
      if (response.value.state === 'current') setError('当前已是最新版本。')
      else if (response.value.state === 'disabled') setError('当前环境不检查更新。')
      else if (response.value.state === 'failed') setError('更新检查没有完成，可以再试。')
    } catch {
      setError('更新检查没有影响当前阅读。')
    } finally {
      setBusy(false)
    }
  }

  async function choose(action: 'confirm' | 'cancel' | 'install') {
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
      onCancel={event => {
        event.preventDefault()
        if (phase === 'awaiting-download' || phase === 'downloading') void choose('cancel')
        else dialog.current?.close()
      }}>
      {visible && <>
        <h2 id="update-prompt-title">{release ? `发现版本 ${release.version}` : '更新没有完成'}</h2>
        <p id="update-prompt-note">{release?.summary ?? '安装包未通过校验，临时文件已删除，当前阅读不受影响。'}</p>
        {release && <p>下载大小 {formatUpdateBytes(release.bytes)}</p>}
        {phase === 'downloading' && snapshot && <p>已下载 {formatUpdateBytes(snapshot.status.receivedBytes)} / {formatUpdateBytes(snapshot.status.totalBytes ?? release?.bytes ?? 0)}，正在校验，可以取消。</p>}
        {phase === 'awaiting-download' && snapshot?.consented && <p>已确认下载。安装包尚未开始传输，可以取消。</p>}
        {phase === 'awaiting-install' && <p>安装包已通过来源、完整性和签名校验，尚未安装。</p>}
        {phase === 'installing' && <p>已保存可读书库快照，当前版本尚未替换。</p>}
        {phase === 'failed' && release && <p>安装包未通过校验，临时文件已删除，当前阅读不受影响。</p>}
        {error && <p role="alert">{error}</p>}
        <div className="theme-dialog-actions">
          {(phase === 'awaiting-download' || phase === 'downloading') &&
            <button className="secondary-button" onClick={() => void choose('cancel')}>取消</button>}
          {phase === 'awaiting-download' && !snapshot?.consented &&
            <button className="primary-button" disabled={busy} onClick={() => void choose('confirm')}>下载更新</button>}
          {phase === 'awaiting-install' &&
            <button className="primary-button" disabled={busy} onClick={() => void choose('install')}>安装更新</button>}
          {phase === 'awaiting-install' &&
            <button className="secondary-button" type="button" onClick={() => setLaterRevision(snapshot?.revision ?? 0)}>稍后安装</button>}
          {phase === 'failed' &&
            <button className="primary-button" disabled={busy} onClick={() => void retry()}>重试</button>}
          {(phase === 'awaiting-install' || phase === 'installing' || phase === 'failed') &&
            <button className="secondary-button" onClick={() => dialog.current?.close()}>关闭</button>}
        </div>
      </>}
    </dialog>
  )
}
