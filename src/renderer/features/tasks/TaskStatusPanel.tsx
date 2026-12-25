import type { CSSProperties } from 'react'
import type { TaskSnapshot, TaskState } from '../../../shared/domain'
import type { CongReadV1Api } from '../../../shared/ipc'
import {
  getTaskErrorLabels,
  getTaskPhaseLabels,
  getTaskStateLabels,
  getTaskTypeLabels,
  localizeMessage,
  useLocale,
  useTr,
} from '../../i18n'
import { useTaskStatus } from './useTaskStatus'

type TaskApi = CongReadV1Api['tasks']

const ACTIVE_STATES = new Set<TaskState>(['queued', 'running', 'cancelling'])

function visibleTasks(snapshots: readonly TaskSnapshot[]): readonly TaskSnapshot[] {
  const active = snapshots.filter((snapshot) => ACTIVE_STATES.has(snapshot.state))
  const recent = snapshots.filter((snapshot) => !ACTIVE_STATES.has(snapshot.state))
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)).slice(0, 3)
  return [...active, ...recent]
}

function TaskProgress({ task }: { readonly task: TaskSnapshot }) {
  const locale = useLocale()
  const typeLabels = getTaskTypeLabels(locale)
  const stateLabels = getTaskStateLabels(locale)
  const progressLabel = locale === 'en' ? `${typeLabels[task.type]} progress` : `${typeLabels[task.type]}进度`
  if (task.totalUnits === null) {
    const terminal = !ACTIVE_STATES.has(task.state)
    const complete = task.state === 'succeeded'
    const terminalStyle = { '--task-progress': complete ? '100%' : '0%' } as CSSProperties
    return (
      <div className={`task-progress ${terminal ? 'task-progress-terminal' : 'task-progress-indeterminate'}`}
        role="progressbar"
        aria-label={progressLabel} aria-valuemin={0} aria-valuemax={100}
        {...(complete ? { 'aria-valuenow': 100, 'aria-valuetext': '100%' } : {
          'aria-valuetext': terminal ? stateLabels[task.state] : (locale === 'en' ? 'Progress unknown' : '进度未知'),
        })}>
        <span style={terminal ? terminalStyle : undefined} />
      </div>
    )
  }
  if (task.totalUnits === 0) {
    const percentage = task.state === 'succeeded' ? 100 : 0
    const style = { '--task-progress': `${percentage}%` } as CSSProperties
    return (
      <div className={`task-progress ${ACTIVE_STATES.has(task.state) ? '' : 'task-progress-terminal'}`.trim()}
        role="progressbar" aria-label={progressLabel}
        aria-valuemin={0} aria-valuemax={100} aria-valuenow={percentage} aria-valuetext={`${percentage}%`}>
        <span style={style} />
      </div>
    )
  }
  const percentage = Math.min(100, Math.round((task.completedUnits / task.totalUnits) * 100))
  const style = { '--task-progress': `${percentage}%` } as CSSProperties
  return (
    <div className="task-progress" role="progressbar" aria-label={progressLabel}
      aria-valuemin={0} aria-valuemax={100} aria-valuenow={percentage} aria-valuetext={`${percentage}%`}>
      <span style={style} />
    </div>
  )
}

export interface TaskStatusPanelProps {
  readonly taskApi?: TaskApi
}

export function TaskStatusPanel({ taskApi }: TaskStatusPanelProps) {
  const locale = useLocale()
  const tr = useTr()
  const typeLabels = getTaskTypeLabels(locale)
  const stateLabels = getTaskStateLabels(locale)
  const phaseLabels = getTaskPhaseLabels(locale)
  const errorLabels = getTaskErrorLabels(locale)
  const { snapshots, cancellingIds, cancelErrors, subscriptionError, cancel } = useTaskStatus(taskApi)
  const tasks = visibleTasks(snapshots)
  if (tasks.length === 0 && subscriptionError === null) return null
  const activeCount = tasks.filter((task) => ACTIVE_STATES.has(task.state)).length
  const liveSummary = tasks.map((task) => {
    const cancelError = cancelErrors.get(task.id)
    const error = task.state === 'failed' && task.errorCode
      ? errorLabels[task.errorCode]
      : (cancelError ? localizeMessage(cancelError, locale) : undefined)
    return locale === 'en'
      ? `${typeLabels[task.type]}: ${stateLabels[task.state]}, ${phaseLabels[task.phase]}${error ? `, ${error}` : ''}`
      : `${typeLabels[task.type]}：${stateLabels[task.state]}，${phaseLabels[task.phase]}${error ? `，${error}` : ''}`
  }).join(locale === 'en' ? '; ' : '；')
  return (
    <section className="task-status-panel" aria-label={tr('后台任务', 'Background tasks')} aria-live="off">
      <div className="task-status-heading">
        <h2>{tr('后台任务', 'Background tasks')}</h2>
        <span>{activeCount > 0 ? (locale === 'en' ? `${activeCount} running` : `${activeCount} 项进行中`) : tr('最近任务', 'Recent')}</span>
      </div>
      {subscriptionError ? <p className="task-status-error">{localizeMessage(subscriptionError, locale)}</p> : null}
      <ul className="task-status-list">
        {tasks.map((task) => {
          const cancelling = cancellingIds.has(task.id)
          const cancelError = cancelErrors.get(task.id)
          const error = task.state === 'failed' && task.errorCode
            ? errorLabels[task.errorCode]
            : (cancelError ? localizeMessage(cancelError, locale) : undefined)
          return (
            <li className={`task-status-item task-state-${task.state}`} key={task.id}>
              <div className="task-status-copy">
                <strong>{typeLabels[task.type]}</strong>
                <span>{stateLabels[task.state]} · {phaseLabels[task.phase]}</span>
              </div>
              <TaskProgress task={task} />
              {error ? <p className="task-status-error">{error}</p> : null}
              {task.canCancel ? (
                <button className="task-cancel-button" type="button" disabled={cancelling}
                  aria-label={locale === 'en' ? `Cancel ${typeLabels[task.type]} task` : `取消${typeLabels[task.type]}任务`}
                  onClick={() => void cancel(task.id)}>
                  {cancelling ? tr('取消中…', 'Cancelling…') : tr('取消', 'Cancel')}
                </button>
              ) : null}
            </li>
          )
        })}
      </ul>
      <p className="task-status-live" role="status" aria-live="polite" aria-atomic="true">
        {liveSummary || tr('暂时无法获取后台任务状态', 'Unable to fetch background task status')}
      </p>
    </section>
  )
}
