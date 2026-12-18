import type { CSSProperties } from 'react'
import type { TaskErrorCode, TaskPhase, TaskSnapshot, TaskState, TaskType } from '../../../shared/domain'
import type { CongReadV1Api } from '../../../shared/ipc'
import { useTaskStatus } from './useTaskStatus'

type TaskApi = CongReadV1Api['tasks']

const TYPE_LABELS: Readonly<Record<TaskType, string>> = Object.freeze({
  import: '导入', analyze: '章节分析', index: '建立索引', thumbnail: '生成封面',
  reencode: '转换编码', backup: '创建备份', restore: '恢复备份', purge: '清空回收站',
})
const STATE_LABELS: Readonly<Record<TaskState, string>> = Object.freeze({
  queued: '等待中', running: '进行中', cancelling: '正在取消',
  succeeded: '已完成', failed: '失败', cancelled: '已取消',
})
const PHASE_LABELS: Readonly<Record<TaskPhase, string>> = Object.freeze({
  waiting: '等待开始', computing: '处理中', committing: '正在安全写入',
  finalizing: '正在完成', finished: '已结束',
})
const ERROR_LABELS: Readonly<Record<TaskErrorCode, string>> = Object.freeze({
  INVALID_INPUT: '任务输入无效。', NOT_FOUND: '任务所需内容不存在。',
  PERMISSION_DENIED: '没有完成任务所需的权限。', UNSUPPORTED: '暂不支持此任务。',
  RESOURCE_EXHAUSTED: '设备资源不足，请稍后重试。', IO_FAILED: '读取或写入失败。',
  STORAGE_FAILED: '保存任务结果失败。', CONFLICT: '任务与当前状态冲突。',
  WORKER_FAILED: '后台处理失败，请重试。', INTERNAL_ERROR: '任务遇到内部错误，请重试。',
})

const ACTIVE_STATES = new Set<TaskState>(['queued', 'running', 'cancelling'])

function visibleTasks(snapshots: readonly TaskSnapshot[]): readonly TaskSnapshot[] {
  const active = snapshots.filter((snapshot) => ACTIVE_STATES.has(snapshot.state))
  const recent = snapshots.filter((snapshot) => !ACTIVE_STATES.has(snapshot.state))
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)).slice(0, 3)
  return [...active, ...recent]
}

function TaskProgress({ task }: { readonly task: TaskSnapshot }) {
  if (task.totalUnits === null) {
    const terminal = !ACTIVE_STATES.has(task.state)
    const complete = task.state === 'succeeded'
    const terminalStyle = { '--task-progress': complete ? '100%' : '0%' } as CSSProperties
    return (
      <div className={`task-progress ${terminal ? 'task-progress-terminal' : 'task-progress-indeterminate'}`}
        role="progressbar"
        aria-label={`${TYPE_LABELS[task.type]}进度`} aria-valuemin={0} aria-valuemax={100}
        {...(complete ? { 'aria-valuenow': 100, 'aria-valuetext': '100%' } : {
          'aria-valuetext': terminal ? STATE_LABELS[task.state] : '进度未知',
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
        role="progressbar" aria-label={`${TYPE_LABELS[task.type]}进度`}
        aria-valuemin={0} aria-valuemax={100} aria-valuenow={percentage} aria-valuetext={`${percentage}%`}>
        <span style={style} />
      </div>
    )
  }
  const percentage = Math.min(100, Math.round((task.completedUnits / task.totalUnits) * 100))
  const style = { '--task-progress': `${percentage}%` } as CSSProperties
  return (
    <div className="task-progress" role="progressbar" aria-label={`${TYPE_LABELS[task.type]}进度`}
      aria-valuemin={0} aria-valuemax={100} aria-valuenow={percentage} aria-valuetext={`${percentage}%`}>
      <span style={style} />
    </div>
  )
}

export interface TaskStatusPanelProps {
  readonly taskApi?: TaskApi
}

export function TaskStatusPanel({ taskApi }: TaskStatusPanelProps) {
  const { snapshots, cancellingIds, cancelErrors, subscriptionError, cancel } = useTaskStatus(taskApi)
  const tasks = visibleTasks(snapshots)
  if (tasks.length === 0 && subscriptionError === null) return null
  const activeCount = tasks.filter((task) => ACTIVE_STATES.has(task.state)).length
  const liveSummary = tasks.map((task) => {
    const error = task.state === 'failed' && task.errorCode
      ? ERROR_LABELS[task.errorCode]
      : cancelErrors.get(task.id)
    return `${TYPE_LABELS[task.type]}：${STATE_LABELS[task.state]}，${PHASE_LABELS[task.phase]}${error ? `，${error}` : ''}`
  }).join('；')
  return (
    <section className="task-status-panel" aria-label="后台任务" aria-live="off">
      <div className="task-status-heading">
        <h2>后台任务</h2>
        <span>{activeCount > 0 ? `${activeCount} 项进行中` : '最近任务'}</span>
      </div>
      {subscriptionError ? <p className="task-status-error">{subscriptionError}</p> : null}
      <ul className="task-status-list">
        {tasks.map((task) => {
          const cancelling = cancellingIds.has(task.id)
          const error = task.state === 'failed' && task.errorCode ? ERROR_LABELS[task.errorCode] : cancelErrors.get(task.id)
          return (
            <li className={`task-status-item task-state-${task.state}`} key={task.id}>
              <div className="task-status-copy">
                <strong>{TYPE_LABELS[task.type]}</strong>
                <span>{STATE_LABELS[task.state]} · {PHASE_LABELS[task.phase]}</span>
              </div>
              <TaskProgress task={task} />
              {error ? <p className="task-status-error">{error}</p> : null}
              {task.canCancel ? (
                <button className="task-cancel-button" type="button" disabled={cancelling}
                  aria-label={`取消${TYPE_LABELS[task.type]}任务`} onClick={() => void cancel(task.id)}>
                  {cancelling ? '取消中…' : '取消'}
                </button>
              ) : null}
            </li>
          )
        })}
      </ul>
      <p className="task-status-live" role="status" aria-live="polite" aria-atomic="true">
        {liveSummary || '暂时无法获取后台任务状态'}
      </p>
    </section>
  )
}
