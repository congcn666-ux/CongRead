import { randomUUID } from 'node:crypto'
import type { TaskCoordinator, TaskExecutionContext } from '../services/tasks/coordinator'
import type { BackupStagingProgress } from '../services/backup/snapshot-collector'

export const cancelled = { ok: false, error: { code: 'CANCELLED', message: '操作已取消。' } } as const

export function runBackupTask<T>(coordinator: TaskCoordinator, type: 'backup' | 'restore',
  execute: (task: TaskExecutionContext) => Promise<T>): Promise<T> {
  const id = randomUUID()
  return new Promise((resolve, reject) => {
    let result: T
    let failure: unknown
    coordinator.enqueue({ id, type, totalUnits: 100, execute: async task => {
      try {
        task.signal.throwIfAborted()
        result = await execute(task)
      } catch (error) { failure = error; throw error }
    } })
    const stop = coordinator.subscribe(snapshots => {
      const current = snapshots.find(item => item.id === id)
      if (!current?.finishedAt) return
      stop()
      if (current.state === 'succeeded') resolve(result)
      else reject(current.state === 'cancelled' ? cancelled : failure ?? new Error('备份任务失败。'))
    })
  })
}

export function stagingProgress(task: TaskExecutionContext, label: string) {
  let last = -1
  return ({ phase, completedUnits, totalUnits }: BackupStagingProgress) => {
    const percent = phase === 'snapshot' ? 5 : phase === 'collect' ? 10 :
      15 + Math.floor(70 * completedUnits / totalUnits)
    if (percent <= last) return
    last = percent
    task.reportProgress({ completedUnits: percent, message: label })
  }
}
