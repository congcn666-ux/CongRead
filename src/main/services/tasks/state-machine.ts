import { TASK_SNAPSHOT_SCHEMA_VERSION, copyTaskSnapshot, isTaskErrorCode, isTaskId, isTaskSnapshot,
  isTaskType, type TaskErrorCode, type TaskSnapshot, type TaskType } from '../../../shared/domain'

export type TaskTransition =
  | { type: 'start'; at: string }
  | { type: 'update-progress'; at: string; completedUnits: number; totalUnits?: number | null; message?: string | null }
  | { type: 'enter-commit'; at: string }
  | { type: 'enter-finalize'; at: string }
  | { type: 'request-cancel'; at: string }
  | { type: 'cancel'; at: string }
  | { type: 'succeed'; at: string }
  | { type: 'fail'; at: string; errorCode: TaskErrorCode }
export class TaskStateTransitionError extends Error {
  constructor() { super('Invalid task state transition'); this.name = 'TaskStateTransitionError' }
}
function reject(): never { throw new TaskStateTransitionError() }
function after(value: string, minimum: string): void {
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString() !== value || parsed < Date.parse(minimum)) reject()
}
function terminal(s: TaskSnapshot, state: 'succeeded' | 'failed' | 'cancelled', at: string,
  errorCode: TaskErrorCode | null): TaskSnapshot {
  after(at, s.updatedAt)
  return copyTaskSnapshot({ ...s, state, phase: 'finished', canCancel: false, updatedAt: at, finishedAt: at, errorCode })
}
export function createTaskSnapshot(input: { id: string; type: TaskType; createdAt: string; totalUnits?: number | null }): TaskSnapshot {
  const snapshot = { schemaVersion: TASK_SNAPSHOT_SCHEMA_VERSION, id: input.id, type: input.type,
    state: 'queued', phase: 'waiting', completedUnits: 0, totalUnits: input.totalUnits ?? null,
    message: null, errorCode: null, canCancel: true, createdAt: input.createdAt, updatedAt: input.createdAt,
    startedAt: null, finishedAt: null } satisfies TaskSnapshot
  if (!isTaskId(input.id) || !isTaskType(input.type) || !isTaskSnapshot(snapshot)) reject()
  return copyTaskSnapshot(snapshot)
}
export function transitionTask(s: TaskSnapshot, event: TaskTransition): TaskSnapshot {
  if (!isTaskSnapshot(s) || s.state === 'succeeded' || s.state === 'failed' || s.state === 'cancelled') reject()
  let next: TaskSnapshot
  switch (event.type) {
    case 'start':
      if (s.state !== 'queued') reject()
      after(event.at, s.updatedAt)
      next = { ...s, state: 'running', phase: 'computing', updatedAt: event.at, startedAt: event.at }; break
    case 'update-progress': {
      if (s.state !== 'running' || s.phase === 'finalizing') reject()
      after(event.at, s.updatedAt)
      const totalUnits = event.totalUnits === undefined ? s.totalUnits : event.totalUnits
      if (s.totalUnits !== null && totalUnits !== s.totalUnits) reject()
      if (event.completedUnits < s.completedUnits) reject()
      next = { ...s, completedUnits: event.completedUnits, totalUnits, updatedAt: event.at,
        message: event.message === undefined ? s.message : event.message }; break
    }
    case 'enter-commit':
      if (s.state !== 'running' || s.phase !== 'computing') reject()
      after(event.at, s.updatedAt)
      next = { ...s, phase: 'committing', canCancel: false, updatedAt: event.at }; break
    case 'enter-finalize':
      if (s.state !== 'running' || (s.phase !== 'computing' && s.phase !== 'committing')) reject()
      after(event.at, s.updatedAt)
      next = { ...s, phase: 'finalizing', canCancel: false, updatedAt: event.at }; break
    case 'request-cancel':
      if (s.state === 'queued') next = terminal(s, 'cancelled', event.at, null)
      else if (s.state === 'running' && s.phase === 'computing') {
        after(event.at, s.updatedAt)
        next = { ...s, state: 'cancelling', canCancel: false, updatedAt: event.at }
      } else reject()
      break
    case 'cancel':
      if (s.state !== 'cancelling') reject()
      next = terminal(s, 'cancelled', event.at, null); break
    case 'succeed':
      if (s.state !== 'running' || (s.totalUnits !== null && s.completedUnits !== s.totalUnits)) reject()
      next = terminal(s, 'succeeded', event.at, null); break
    case 'fail':
      if (!isTaskErrorCode(event.errorCode)) reject()
      next = terminal(s, 'failed', event.at, event.errorCode); break
  }
  if (!isTaskSnapshot(next)) reject()
  return copyTaskSnapshot(next)
}
