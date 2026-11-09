import type { ChapterFacts } from '../../../shared/chapters/contracts'
import type { TaskSnapshot } from '../../../shared/domain'

interface Props {
  facts: ChapterFacts
  task: TaskSnapshot | null
  cancelling: boolean
  cancelError: string | null
  onCancel(): void
  onCancelUnavailable(): void
}

function taskLabel(task: TaskSnapshot): string {
  if (task.state === 'queued') return '等待章节分析，可继续阅读正文。'
  if (task.state === 'cancelling') return '正在取消章节分析，可继续阅读正文。'
  if (task.state === 'cancelled') return '章节分析已取消，可继续阅读正文。'
  if (task.state === 'failed') return '章节分析失败，可继续阅读正文。'
  if (task.state === 'succeeded') return '章节分析已完成。'
  if (task.phase === 'committing') return '正在保存目录，暂时无法取消，可继续阅读正文。'
  if (task.phase === 'finalizing') return '正在完成目录，暂时无法取消，可继续阅读正文。'
  return '正在分析章节，可继续阅读正文。'
}

export function ChapterAnalysisStatus({ facts, task, cancelling, cancelError, onCancel, onCancelUnavailable }: Props) {
  const cancelRef = useRef<HTMLButtonElement | null>(null)
  const keepFocus = useCallback((element: HTMLButtonElement | null) => {
    if (!element && cancelRef.current === document.activeElement) onCancelUnavailable()
    cancelRef.current = element
  }, [onCancelUnavailable])
  if (facts.state === 'unsupported') return <p className="chapter-message">当前书籍暂不支持目录，可继续阅读正文。</p>
  const active = task && ['queued', 'running', 'cancelling'].includes(task.state)
  const percentage = task && task.totalUnits !== null && task.totalUnits > 0
    ? Math.round(task.completedUnits / task.totalUnits * 100) : null
  return <div className="chapter-analysis">
    {task && <p className="chapter-message" role="status">{cancelling && task.canCancel
      ? '正在取消章节分析，可继续阅读正文。' : taskLabel(task)}</p>}
    {active && <div role="progressbar" className="chapter-analysis-progress" aria-label="章节分析进度"
      aria-valuemin={0} aria-valuemax={100} {...(percentage === null
        ? { 'aria-valuetext': '进度未知' } : { 'aria-valuenow': percentage, 'aria-valuetext': `${percentage}%` })}>
      {percentage === null ? '处理中…' : `${percentage}%`}
    </div>}
    {facts.state !== 'ready' && (!task || task.state === 'succeeded') &&
      <p className="chapter-message">{facts.state === 'stale'
        ? '目录尚未就绪，需要重新分析，可继续阅读正文。' : '目录尚未就绪，尚未分析，可继续阅读正文。'}</p>}
    {task?.canCancel && <button ref={keepFocus} className="toolbar-button" type="button" aria-label="取消章节分析"
      disabled={cancelling} onClick={onCancel}>{cancelling ? '正在取消…' : '取消章节分析'}</button>}
    {cancelError && <p className="chapter-error" role="alert">{cancelError}</p>}
  </div>
}
import { useCallback, useRef } from 'react'
