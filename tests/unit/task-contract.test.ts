import { describe, expect, it } from 'vitest'
import { MAX_SERIALIZED_TASK_SNAPSHOT_BYTES, TaskSnapshotValidationError, copyTaskSnapshot,
  deserializeTaskSnapshot, isTaskId, isTaskSnapshot, serializeTaskSnapshot } from '../../src/shared/domain'
import { createTaskSnapshot, transitionTask } from '../../src/main/services/tasks/state-machine'
const now = '2026-09-03T00:00:00.000Z'
describe('TaskSnapshot 严格契约', () => {
  it('受限序列化往返返回冻结副本', () => {
    const source = transitionTask(createTaskSnapshot({ id: 'task:01', type: 'analyze', createdAt: now }),
      { type: 'start', at: '2026-09-03T00:00:01.000Z' })
    const copy = copyTaskSnapshot(source)
    const decoded = deserializeTaskSnapshot(serializeTaskSnapshot(source))
    expect(copy).not.toBe(source); expect(decoded).toEqual(source)
    expect(Object.isFrozen(copy)).toBe(true); expect(Object.isFrozen(decoded)).toBe(true)
  })
  it('拒绝未知字段、非 plain object、损坏或超限 JSON 和非规范时间', () => {
    const s = createTaskSnapshot({ id: 'task-1', type: 'index', createdAt: now })
    expect(isTaskSnapshot({ ...s, path: 'C:\\secret.txt' })).toBe(false)
    expect(isTaskSnapshot(Object.assign(new Error('secret'), s))).toBe(false)
    expect(isTaskSnapshot({ ...s, createdAt: '2026-09-03' })).toBe(false)
    expect(() => deserializeTaskSnapshot('{')).toThrow(TaskSnapshotValidationError)
    expect(() => deserializeTaskSnapshot(' '.repeat(MAX_SERIALIZED_TASK_SNAPSHOT_BYTES + 1))).toThrow(TaskSnapshotValidationError)
  })
  it('限制 ID、数值、文本和错误码且无异常细节字段', () => {
    const s = createTaskSnapshot({ id: 'task-1', type: 'backup', createdAt: now })
    expect(isTaskId('task:abc_1.2')).toBe(true); expect(isTaskId('../secret')).toBe(false)
    expect(isTaskSnapshot({ ...s, completedUnits: Number.NaN })).toBe(false)
    expect(isTaskSnapshot({ ...s, completedUnits: 0.5 })).toBe(false)
    expect(isTaskSnapshot({ ...s, completedUnits: 2, totalUnits: 1 })).toBe(false)
    expect(isTaskSnapshot({ ...s, message: 'bad\u0000text' })).toBe(false)
    expect(isTaskSnapshot({ ...s, error: new Error('secret') })).toBe(false)
    expect(isTaskSnapshot({ ...s, errorCode: 'UNKNOWN' })).toBe(false)
  })
  it('拒绝字段间状态语义矛盾', () => {
    const s = createTaskSnapshot({ id: 'task-1', type: 'backup', createdAt: now })
    expect(isTaskSnapshot({ ...s, canCancel: false })).toBe(false)
    expect(isTaskSnapshot({ ...s, state: 'failed', phase: 'finished', finishedAt: now, errorCode: null })).toBe(false)
    expect(isTaskSnapshot({ ...s, state: 'succeeded', phase: 'finished', canCancel: false,
      finishedAt: now })).toBe(false)
    const running = transitionTask(s, { type: 'start', at: now })
    expect(isTaskSnapshot({ ...running, state: 'succeeded', phase: 'finished', canCancel: false,
      totalUnits: 2, completedUnits: 1, finishedAt: now })).toBe(false)
  })
})
