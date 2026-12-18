import { useRef, useState } from 'react'

export function BackupDialog({ disabled }: { disabled: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')

  async function save() {
    setBusy(true)
    setMessage('')
    setError('')
    try {
      const result = await window.congRead.backup.create({ destination: 'file-dialog' })
      if (result.ok) setMessage('备份已保存。')
      else if (result.error.code === 'CANCELLED') setMessage('已取消备份。')
      else setError(result.error.message)
    } catch {
      setError('无法创建备份，请重试。')
    } finally { setBusy(false) }
  }

  return <>
    <button type="button" className="secondary-button" disabled={disabled} onClick={() => {
      setMessage('')
      setError('')
      dialog.current?.showModal()
    }}>备份书库</button>
    <dialog ref={dialog} className="theme-dialog" aria-labelledby="backup-title" aria-describedby="backup-warning"
      onCancel={event => { if (busy) event.preventDefault() }}>
      <h2 id="backup-title">备份书库</h2>
      <p id="backup-warning"><strong>普通备份不加密。</strong>文件包含书籍正文、回收站、笔记、阅读记录和设置，请保存在只有你能访问的位置。</p>
      <p role="status">{busy ? '正在创建备份…' : message}</p>
      {error && <p role="alert">{error}</p>}
      <div className="theme-dialog-actions">
        <button type="button" className="secondary-button" disabled={busy} onClick={() => dialog.current?.close()}>关闭</button>
        <button type="button" className="primary-button" aria-disabled={busy} onClick={() => { if (!busy) void save() }}>选择保存位置</button>
      </div>
    </dialog>
  </>
}
