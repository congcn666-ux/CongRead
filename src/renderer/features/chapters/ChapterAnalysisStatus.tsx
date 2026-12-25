import { useCallback, useRef } from 'react'
import type { ChapterFacts } from '../../../shared/chapters/contracts'
import type { TaskSnapshot } from '../../../shared/domain'
import { localizeMessage, useLocale, useTr, type ResolvedLocale } from '../../i18n'

interface Props {
  facts: ChapterFacts
  task: TaskSnapshot | null
  cancelling: boolean
  cancelError: string | null
  onCancel(): void
  onCancelUnavailable(): void
}

function taskLabel(task: TaskSnapshot, locale: ResolvedLocale): string {
  if (locale === 'en') {
    if (task.state === 'queued') return 'Chapter analysis queued. You can keep reading.'
    if (task.state === 'cancelling') return 'Cancelling chapter analysis. You can keep reading.'
    if (task.state === 'cancelled') return 'Chapter analysis cancelled. You can keep reading.'
    if (task.state === 'failed') return 'Chapter analysis failed. You can keep reading.'
    if (task.state === 'succeeded') return 'Chapter analysis complete.'
    if (task.phase === 'committing') return 'Saving table of contents (cannot cancel). You can keep reading.'
    if (task.phase === 'finalizing') return 'Finalizing table of contents (cannot cancel). You can keep reading.'
    return 'Analyzing chapters. You can keep reading.'
  }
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
  const locale = useLocale()
  const tr = useTr()
  const cancelRef = useRef<HTMLButtonElement | null>(null)
  const keepFocus = useCallback((element: HTMLButtonElement | null) => {
    if (!element && cancelRef.current === document.activeElement) onCancelUnavailable()
    cancelRef.current = element
  }, [onCancelUnavailable])
  if (facts.state === 'unsupported') {
    return <p className="chapter-message">{tr('当前书籍暂不支持目录，可继续阅读正文。', 'Table of contents is not supported for this book. You can keep reading.')}</p>
  }
  const active = task && ['queued', 'running', 'cancelling'].includes(task.state)
  const percentage = task && task.totalUnits !== null && task.totalUnits > 0
    ? Math.round(task.completedUnits / task.totalUnits * 100) : null
  return <div className="chapter-analysis">
    {task && <p className="chapter-message" role="status">{cancelling && task.canCancel
      ? tr('正在取消章节分析，可继续阅读正文。', 'Cancelling chapter analysis. You can keep reading.') : taskLabel(task, locale)}</p>}
    {active && <div role="progressbar" className="chapter-analysis-progress" aria-label={tr('章节分析进度', 'Chapter analysis progress')}
      aria-valuemin={0} aria-valuemax={100} {...(percentage === null
        ? { 'aria-valuetext': tr('进度未知', 'Progress unknown') } : { 'aria-valuenow': percentage, 'aria-valuetext': `${percentage}%` })}>
      {percentage === null ? tr('处理中…', 'Processing…') : `${percentage}%`}
    </div>}
    {facts.state !== 'ready' && (!task || task.state === 'succeeded') &&
      <p className="chapter-message">{facts.state === 'stale'
        ? tr('目录尚未就绪，需要重新分析，可继续阅读正文。', 'Table of contents is outdated and needs re-analysis. You can keep reading.')
        : tr('目录尚未就绪，尚未分析，可继续阅读正文。', 'Table of contents is not ready yet. You can keep reading.')}</p>}
    {task?.canCancel && <button ref={keepFocus} className="toolbar-button" type="button" aria-label={tr('取消章节分析', 'Cancel chapter analysis')}
      disabled={cancelling} onClick={onCancel}>{cancelling ? tr('正在取消…', 'Cancelling…') : tr('取消章节分析', 'Cancel analysis')}</button>}
    {cancelError && <p className="chapter-error" role="alert">{localizeMessage(cancelError, locale)}</p>}
  </div>
}
