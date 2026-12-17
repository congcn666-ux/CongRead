import { useState } from 'react'
import type { AnnotationExportRequest } from '../../../shared/ipc'

type Format = AnnotationExportRequest['format']
const formats = { md: 'Markdown', txt: 'TXT' }

export function ExportBook({ bookId }: { bookId: string }) {
  const [format, setFormat] = useState<Format>('md')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')

  async function save() {
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const result = await window.congRead.annotations.exportBook({ bookId, format })
      if (!result.ok) setError(result.error.message)
      else setMessage(result.value.state === 'cancelled' ? '已取消导出。' : '已导出 ' + formats[format] + '。')
    } catch {
      setError('导出失败，请重试。')
    } finally {
      setBusy(false)
    }
  }

  return <footer className="export-book">
    <div>
      <select aria-label="导出格式" value={format} disabled={busy} onChange={event => {
        setFormat(event.target.value as Format)
        setMessage('')
        setError('')
      }}>
        <option value="md">Markdown</option>
        <option value="txt">TXT</option>
      </select>
      <button type="button" className="secondary-button" disabled={busy} onClick={() => void save()}>导出笔记与摘录</button>
    </div>
    {error ? <p role="alert">{error}</p> : <p role="status" aria-label="导出状态">{busy ? '正在导出…' : message || '包含本书全部书签、划线和笔记。'}</p>}
  </footer>
}
