import { useState } from 'react'
import type { AnnotationExportRequest } from '../../../shared/ipc'
import { localizeMessage, useLocale, useTr } from '../../i18n'

type Format = AnnotationExportRequest['format']
const formats = { md: 'Markdown', txt: 'TXT' }

export function ExportBook({ bookId }: { bookId: string }) {
  const locale = useLocale()
  const tr = useTr()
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
      if (!result.ok) setError(localizeMessage(result.error.message, locale))
      else setMessage(result.value.state === 'cancelled'
        ? tr('已取消导出。', 'Export cancelled.')
        : locale === 'en' ? `Exported ${formats[format]}.` : '已导出 ' + formats[format] + '。')
    } catch {
      setError(tr('导出失败，请重试。', 'Export failed. Please try again.'))
    } finally {
      setBusy(false)
    }
  }

  return <footer className="export-book">
    <div>
      <select aria-label={tr('导出格式', 'Export format')} value={format} disabled={busy} onChange={event => {
        setFormat(event.target.value as Format)
        setMessage('')
        setError('')
      }}>
        <option value="md">Markdown</option>
        <option value="txt">TXT</option>
      </select>
      <button type="button" className="secondary-button" disabled={busy} onClick={() => void save()}>
        {tr('导出笔记与摘录', 'Export notes')}
      </button>
    </div>
    {error ? <p role="alert">{error}</p> : <p role="status" aria-label={tr('导出状态', 'Export status')}>
      {busy ? tr('正在导出…', 'Exporting…') : message || tr('包含本书全部书签、划线和笔记。', 'Includes all bookmarks, highlights, and notes for this book.')}
    </p>}
  </footer>
}
