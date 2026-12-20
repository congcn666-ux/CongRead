import { useState } from 'react'
import { useAppStore } from '../stores/app-store'

function label(code: string | null) {
  if (!code) return '成功'
  if (code === 'CANCELLED') return '已取消'
  if (code === 'DUPLICATE_BOOK') return '重复'
  return '失败'
}

function itemStatus(code: string | null) {
  if (code === 'DRM_NOT_SUPPORTED') return '受 DRM 保护'
  if (code === 'DECODE_FAILED') return '文件已损坏或无法解析'
  if (code === 'UNSUPPORTED_FILE') return '不支持此格式'
  if (code === 'FILE_TOO_LARGE') return '文件或内部资源超限'
  return label(code)
}

function recoveryHint(code: string | null) {
  switch (code) {
    case 'FILE_NOT_FOUND': return '找不到文件，请确认文件位置'
    case 'FILE_NOT_READABLE': return '请检查读取权限后重试'
    case 'EMPTY_FILE': return '文件为空，请选择有正文的文件'
    case 'DRM_NOT_SUPPORTED': return '请选择未加密的版本'
    case 'DECODE_FAILED': return '请检查原文件或重新下载'
    case 'UNSUPPORTED_FILE': return '请选择 TXT、EPUB 或 PDF'
    case 'FILE_TOO_LARGE': return '请选择较小的版本'
    case 'STORAGE_FAILED': return '请检查可用空间和写入权限'
    default: return label(code) === '失败' ? '请检查文件后重试' : null
  }
}

export function BatchStatus() {
  const { batch, cancelBatch, dismissBatch, importBook } = useAppStore()
  const [limit, setLimit] = useState(30)
  const [feedback, setFeedback] = useState('')
  if (!batch) return null
  const { items, total, cancelling, finished } = batch
  const { id } = batch
  async function output(action: 'copy' | 'save') {
    const result = await window.congRead.batchReport(id, action)
    setFeedback(!result.ok ? result.error.message : !result.value ? '' : action === 'save' ? '已导出错误码' : '已复制错误码')
  }
  const counts = { 成功: 0, 重复: 0, 失败: 0, 已取消: 0 }
  for (const item of items) counts[label(item.code)]++
  const phase = !finished ? '正在导入' : counts.已取消 ? '已取消导入' : '导入结束'
  const title = cancelling && !finished ? '正在取消导入…'
    : total === null ? finished ? '扫描已停止' : '正在扫描文件夹…'
    : total === 0 ? '没有找到可导入的文件'
    : phase + ' · ' + items.length + ' / ' + total
  return (
    <section className="batch-status" aria-label="批量导入">
      <header>
        <strong role="status">{title}</strong>
        {finished
          ? <button className="secondary-button" onClick={dismissBatch}>关闭结果</button>
          : <button className="secondary-button" disabled={cancelling} onClick={() => void cancelBatch()}>
            {cancelling ? '正在取消…' : '取消导入'}
          </button>}
      </header>
      {!finished && <progress aria-label="导入进度" value={total === null ? undefined : items.length} max={total || 1} />}
      {finished && total !== null && <p>已导入 {counts.成功} 本，重复 {counts.重复} 本，失败 {counts.失败} 本，取消 {counts.已取消} 本。</p>}
      {finished && items.some(item => item.code) && <div className="library-actions">
        {counts.失败 > 0 && <button className="secondary-button" onClick={() => void importBook({ retryBatchId: id })}>重试失败项</button>}
        <button className="secondary-button" onClick={() => void output('copy')}>复制错误码</button>
        <button className="secondary-button" onClick={() => void output('save')}>导出错误码</button>
        <span role="status">{feedback}</span>
      </div>}
      {items.length > 0 && <ol>
        {items.slice(0, limit).map(({ index, name, code }) =>
          <li key={index}><span>{index + 1}. <span>{name}</span>{code && <small> · {code}</small>}<span className="batch-hint">{recoveryHint(code)}</span></span><strong>{itemStatus(code)}</strong></li>)}
        {items.length > limit && <li><button className="secondary-button" onClick={() => setLimit(limit + 30)}>显示更多结果</button></li>}
      </ol>}
    </section>
  )
}
