import { useState } from 'react'
import { useAppStore } from '../stores/app-store'

function label(code: string | null) {
  if (!code) return '成功'
  if (code === 'CANCELLED') return '已取消'
  if (code === 'DUPLICATE_BOOK') return '重复'
  return '失败'
}

export function BatchStatus() {
  const { batch, cancelBatch, dismissBatch } = useAppStore()
  const [limit, setLimit] = useState(30)
  if (!batch) return null
  const { items, total, cancelling, finished } = batch
  const title = total === null ? finished ? '扫描已停止' : '正在扫描文件夹…'
    : total === 0 ? '没有找到可导入的文件'
    : (finished ? '导入结束' : '正在导入') + ' · ' + items.length + ' / ' + total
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
      {items.length > 0 && <ol>
        {items.slice(0, limit).map(({ index, name, code }) =>
          <li key={index}><span>{index + 1}. <span>{name}</span></span><strong>{label(code)}</strong></li>)}
        {items.length > limit && <li><button className="secondary-button" onClick={() => setLimit(limit + 30)}>显示更多结果</button></li>}
      </ol>}
    </section>
  )
}
