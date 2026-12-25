import { useState } from 'react'
import { localizeMessage, useLocale, useTr, type ResolvedLocale } from '../i18n'
import { useAppStore } from '../stores/app-store'

type Bucket = 'ok' | 'duplicate' | 'failed' | 'cancelled'

function bucket(code: string | null): Bucket {
  if (!code) return 'ok'
  if (code === 'CANCELLED') return 'cancelled'
  if (code === 'DUPLICATE_BOOK') return 'duplicate'
  return 'failed'
}

function itemStatus(code: string | null, locale: ResolvedLocale) {
  if (locale === 'en') {
    if (code === 'DRM_NOT_SUPPORTED') return 'DRM protected'
    if (code === 'DECODE_FAILED') return 'Corrupted or unreadable'
    if (code === 'UNSUPPORTED_FILE') return 'Unsupported format'
    if (code === 'FILE_TOO_LARGE') return 'Exceeds size limit'
    const kind = bucket(code)
    return kind === 'ok' ? 'Imported' : kind === 'cancelled' ? 'Cancelled' : kind === 'duplicate' ? 'Duplicate' : 'Failed'
  }
  if (code === 'DRM_NOT_SUPPORTED') return '受 DRM 保护'
  if (code === 'DECODE_FAILED') return '文件已损坏或无法解析'
  if (code === 'UNSUPPORTED_FILE') return '不支持此格式'
  if (code === 'FILE_TOO_LARGE') return '文件或内部资源超限'
  const kind = bucket(code)
  return kind === 'ok' ? '成功' : kind === 'cancelled' ? '已取消' : kind === 'duplicate' ? '重复' : '失败'
}

function recoveryHint(code: string | null, locale: ResolvedLocale) {
  if (locale === 'en') {
    switch (code) {
      case 'FILE_NOT_FOUND': return 'File not found. Check its location.'
      case 'FILE_NOT_READABLE': return 'Check file read permissions and try again.'
      case 'EMPTY_FILE': return 'File is empty. Choose a file with content.'
      case 'DRM_NOT_SUPPORTED': return 'Use a DRM-free copy.'
      case 'DECODE_FAILED': return 'Check the source file or download it again.'
      case 'UNSUPPORTED_FILE': return 'Choose a TXT, EPUB, or PDF file.'
      case 'FILE_TOO_LARGE': return 'Choose a smaller file.'
      case 'STORAGE_FAILED': return 'Check available disk space and write permissions.'
      default: return bucket(code) === 'failed' ? 'Check the file and try again.' : null
    }
  }
  switch (code) {
    case 'FILE_NOT_FOUND': return '找不到文件，请确认文件位置'
    case 'FILE_NOT_READABLE': return '请检查读取权限后重试'
    case 'EMPTY_FILE': return '文件为空，请选择有正文的文件'
    case 'DRM_NOT_SUPPORTED': return '请选择未加密的版本'
    case 'DECODE_FAILED': return '请检查原文件或重新下载'
    case 'UNSUPPORTED_FILE': return '请选择 TXT、EPUB 或 PDF'
    case 'FILE_TOO_LARGE': return '请选择较小的版本'
    case 'STORAGE_FAILED': return '请检查可用空间和写入权限'
    default: return bucket(code) === 'failed' ? '请检查文件后重试' : null
  }
}

export function BatchStatus() {
  const locale = useLocale()
  const tr = useTr()
  const { batch, cancelBatch, dismissBatch, importBook } = useAppStore()
  const [limit, setLimit] = useState(30)
  const [feedback, setFeedback] = useState('')
  if (!batch) return null
  const { items, total, cancelling, finished } = batch
  const { id } = batch
  async function output(action: 'copy' | 'save') {
    const result = await window.congRead.batchReport(id, action)
    setFeedback(!result.ok
      ? localizeMessage(result.error.message, locale)
      : !result.value ? '' : action === 'save' ? tr('已导出错误码', 'Error codes exported') : tr('已复制错误码', 'Error codes copied'))
  }
  const counts = { ok: 0, duplicate: 0, failed: 0, cancelled: 0 }
  for (const item of items) counts[bucket(item.code)]++
  const phase = !finished ? tr('正在导入', 'Importing') : counts.cancelled ? tr('已取消导入', 'Import cancelled') : tr('导入结束', 'Import complete')
  const title = cancelling && !finished ? tr('正在取消导入…', 'Cancelling import…')
    : total === null ? finished ? tr('扫描已停止', 'Scan stopped') : tr('正在扫描文件夹…', 'Scanning folder…')
    : total === 0 ? tr('没有找到可导入的文件', 'No importable files found')
    : phase + ' · ' + items.length + ' / ' + total
  return (
    <section className="batch-status" aria-label={tr('批量导入', 'Batch import')}>
      <header>
        <strong role="status">{title}</strong>
        {finished
          ? <button className="secondary-button" onClick={dismissBatch}>{tr('关闭结果', 'Dismiss')}</button>
          : <button className="secondary-button" disabled={cancelling} onClick={() => void cancelBatch()}>
            {cancelling ? tr('正在取消…', 'Cancelling…') : tr('取消导入', 'Cancel import')}
          </button>}
      </header>
      {!finished && <progress aria-label={tr('导入进度', 'Import progress')} value={total === null ? undefined : items.length} max={total || 1} />}
      {finished && total !== null && <p>{locale === 'en'
        ? `Imported ${counts.ok}, duplicates ${counts.duplicate}, failed ${counts.failed}, cancelled ${counts.cancelled}.`
        : `已导入 ${counts.ok} 本，重复 ${counts.duplicate} 本，失败 ${counts.failed} 本，取消 ${counts.cancelled} 本。`}</p>}
      {finished && items.some(item => item.code) && <div className="library-actions">
        {counts.failed > 0 && <button className="secondary-button" onClick={() => void importBook({ retryBatchId: id })}>
          {tr('重试失败项', 'Retry failed')}
        </button>}
        <button className="secondary-button" onClick={() => void output('copy')}>{tr('复制错误码', 'Copy error codes')}</button>
        <button className="secondary-button" onClick={() => void output('save')}>{tr('导出错误码', 'Export error codes')}</button>
        <span role="status">{feedback}</span>
      </div>}
      {items.length > 0 && <ol>
        {items.slice(0, limit).map(({ index, name, code }) =>
          <li key={index}><span>{index + 1}. <span>{name}</span>{code && <small> · {code}</small>}<span className="batch-hint">{recoveryHint(code, locale)}</span></span><strong>{itemStatus(code, locale)}</strong></li>)}
        {items.length > limit && <li><button className="secondary-button" onClick={() => setLimit(limit + 30)}>
          {tr('显示更多结果', 'Show more results')}
        </button></li>}
      </ol>}
    </section>
  )
}
