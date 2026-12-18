export const TASK_SNAPSHOT_SCHEMA_VERSION = 1 as const
export const TASK_TYPES = ['import', 'analyze', 'index', 'thumbnail', 'reencode', 'backup', 'restore', 'purge'] as const
export type TaskType = (typeof TASK_TYPES)[number]
export const TASK_STATES = ['queued', 'running', 'cancelling', 'succeeded', 'failed', 'cancelled'] as const
export type TaskState = (typeof TASK_STATES)[number]
export const TASK_PHASES = ['waiting', 'computing', 'committing', 'finalizing', 'finished'] as const
export type TaskPhase = (typeof TASK_PHASES)[number]
export const TASK_ERROR_CODES = ['INVALID_INPUT', 'NOT_FOUND', 'PERMISSION_DENIED', 'UNSUPPORTED',
  'RESOURCE_EXHAUSTED', 'IO_FAILED', 'STORAGE_FAILED', 'CONFLICT', 'WORKER_FAILED', 'INTERNAL_ERROR'] as const
export type TaskErrorCode = (typeof TASK_ERROR_CODES)[number]

export interface TaskSnapshot {
  readonly schemaVersion: typeof TASK_SNAPSHOT_SCHEMA_VERSION
  readonly id: string
  readonly type: TaskType
  readonly state: TaskState
  readonly phase: TaskPhase
  readonly completedUnits: number
  readonly totalUnits: number | null
  readonly message: string | null
  readonly errorCode: TaskErrorCode | null
  readonly canCancel: boolean
  readonly createdAt: string
  readonly updatedAt: string
  readonly startedAt: string | null
  readonly finishedAt: string | null
}

export const MAX_TASK_ID_LENGTH = 128
export const MAX_TASK_MESSAGE_LENGTH = 500
export const MAX_SERIALIZED_TASK_SNAPSHOT_BYTES = 4 * 1024
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/u
const KEYS = new Set(['schemaVersion', 'id', 'type', 'state', 'phase', 'completedUnits', 'totalUnits',
  'message', 'errorCode', 'canCancel', 'createdAt', 'updatedAt', 'startedAt', 'finishedAt'])
const TYPES: ReadonlySet<string> = new Set(TASK_TYPES)
const STATES: ReadonlySet<string> = new Set(TASK_STATES)
const PHASES: ReadonlySet<string> = new Set(TASK_PHASES)
const ERROR_CODES: ReadonlySet<string> = new Set(TASK_ERROR_CODES)

function isRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}
function exact(record: Record<string, unknown>): boolean {
  const keys = Object.keys(record)
  return keys.length === KEYS.size && keys.every((key) => KEYS.has(key))
}
function units(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}
function timestamp(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 20 || value.length > 32) return false
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value
}
function nullableTimestamp(value: unknown): value is string | null { return value === null || timestamp(value) }
function displayText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_TASK_MESSAGE_LENGTH &&
    !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u.test(value)
}
export function isTaskId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_TASK_ID_LENGTH && ID.test(value)
}
export function isTaskType(value: unknown): value is TaskType { return typeof value === 'string' && TYPES.has(value) }
export function isTaskState(value: unknown): value is TaskState { return typeof value === 'string' && STATES.has(value) }
export function isTaskPhase(value: unknown): value is TaskPhase { return typeof value === 'string' && PHASES.has(value) }
export function isTaskErrorCode(value: unknown): value is TaskErrorCode {
  return typeof value === 'string' && ERROR_CODES.has(value)
}
function validShape(s: TaskSnapshot): boolean {
  const created = Date.parse(s.createdAt)
  const updated = Date.parse(s.updatedAt)
  const started = s.startedAt === null ? null : Date.parse(s.startedAt)
  const finished = s.finishedAt === null ? null : Date.parse(s.finishedAt)
  if (updated < created || (started !== null && (started < created || started > updated))) return false
  if (finished !== null && finished < (started ?? created)) return false
  if (finished !== null && finished !== updated) return false
  switch (s.state) {
    case 'queued':
      return s.phase === 'waiting' && s.canCancel && s.startedAt === null && s.finishedAt === null && s.errorCode === null
    case 'running':
      return (s.phase === 'computing' || s.phase === 'committing' || s.phase === 'finalizing') &&
        s.canCancel === (s.phase === 'computing') && s.startedAt !== null && s.finishedAt === null && s.errorCode === null
    case 'cancelling':
      return s.phase === 'computing' && !s.canCancel && s.startedAt !== null && s.finishedAt === null && s.errorCode === null
    case 'succeeded':
      return s.phase === 'finished' && !s.canCancel && s.startedAt !== null && s.finishedAt !== null &&
        s.errorCode === null && (s.totalUnits === null || s.completedUnits === s.totalUnits)
    case 'cancelled':
      return s.phase === 'finished' && !s.canCancel && s.finishedAt !== null && s.errorCode === null
    case 'failed':
      return s.phase === 'finished' && !s.canCancel && s.finishedAt !== null && s.errorCode !== null
  }
}
export function isTaskSnapshot(value: unknown): value is TaskSnapshot {
  if (!isRecord(value) || !exact(value)) return false
  if (value.schemaVersion !== 1 || !isTaskId(value.id) || !isTaskType(value.type) || !isTaskState(value.state) ||
    !isTaskPhase(value.phase) || !units(value.completedUnits) ||
    !(value.totalUnits === null || (units(value.totalUnits) && value.completedUnits <= value.totalUnits)) ||
    !(value.message === null || displayText(value.message)) ||
    !(value.errorCode === null || isTaskErrorCode(value.errorCode)) || typeof value.canCancel !== 'boolean' ||
    !timestamp(value.createdAt) || !timestamp(value.updatedAt) ||
    !nullableTimestamp(value.startedAt) || !nullableTimestamp(value.finishedAt)) return false
  return validShape(value as unknown as TaskSnapshot)
}
export class TaskSnapshotValidationError extends Error {
  constructor() { super('Invalid task snapshot'); this.name = 'TaskSnapshotValidationError' }
}
export function copyTaskSnapshot(value: unknown): TaskSnapshot {
  if (!isTaskSnapshot(value)) throw new TaskSnapshotValidationError()
  return Object.freeze({ ...value })
}
export function serializeTaskSnapshot(snapshot: TaskSnapshot): string {
  if (!isTaskSnapshot(snapshot)) throw new TaskSnapshotValidationError()
  const result = JSON.stringify(snapshot)
  if (new TextEncoder().encode(result).byteLength > MAX_SERIALIZED_TASK_SNAPSHOT_BYTES) throw new TaskSnapshotValidationError()
  return result
}
export function deserializeTaskSnapshot(serialized: string): TaskSnapshot {
  if (typeof serialized !== 'string' ||
    new TextEncoder().encode(serialized).byteLength > MAX_SERIALIZED_TASK_SNAPSHOT_BYTES) throw new TaskSnapshotValidationError()
  let value: unknown
  try { value = JSON.parse(serialized) } catch { throw new TaskSnapshotValidationError() }
  return copyTaskSnapshot(value)
}
