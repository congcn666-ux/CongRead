import { describe, expect, it } from 'vitest'
import { createTaskSnapshot, TaskStateTransitionError, transitionTask } from '../../src/main/services/tasks/state-machine'
const createdAt = '2026-09-03T00:00:00.000Z', startedAt = '2026-09-03T00:00:01.000Z',
  finishedAt = '2026-09-03T00:00:02.000Z'
const queued = () => createTaskSnapshot({ id: 'task-1', type: 'import', createdAt, totalUnits: 10 })
const running = () => transitionTask(queued(), { type: 'start', at: startedAt })
describe('后台任务状态机', () => {
  it('完成计算、提交、收尾和成功', () => {
    let s = transitionTask(running(), { type: 'update-progress', at: startedAt, completedUnits: 10, message: '完成' })
    expect(s.canCancel).toBe(true)
    s = transitionTask(s, { type: 'enter-commit', at: startedAt }); expect(s.canCancel).toBe(false)
    s = transitionTask(s, { type: 'enter-finalize', at: startedAt })
    expect(transitionTask(s, { type: 'succeed', at: finishedAt }).state).toBe('succeeded')
  })
  it('区分排队取消与运行中取消确认', () => {
    expect(transitionTask(queued(), { type: 'request-cancel', at: finishedAt }).state).toBe('cancelled')
    let s = transitionTask(running(), { type: 'request-cancel', at: finishedAt })
    expect(s).toMatchObject({ state: 'cancelling', canCancel: false })
    s = transitionTask(s, { type: 'cancel', at: finishedAt }); expect(s.state).toBe('cancelled')
  })
  it('提交及收尾不可取消', () => {
    const commit = transitionTask(running(), { type: 'enter-commit', at: startedAt })
    const final = transitionTask(commit, { type: 'enter-finalize', at: startedAt })
    expect(() => transitionTask(commit, { type: 'request-cancel', at: finishedAt })).toThrow(TaskStateTransitionError)
    expect(() => transitionTask(final, { type: 'request-cancel', at: finishedAt })).toThrow(TaskStateTransitionError)
  })
  it('失败只接受稳定错误码', () => {
    expect(transitionTask(running(), { type: 'fail', at: finishedAt, errorCode: 'WORKER_FAILED' }))
      .toMatchObject({ state: 'failed', errorCode: 'WORKER_FAILED' })
    expect(() => transitionTask(running(), { type: 'fail', at: finishedAt, errorCode: new Error('secret') } as never))
      .toThrow(TaskStateTransitionError)
  })
  it('拒绝非法转换、倒退时间及所有终态出边', () => {
    expect(() => transitionTask(queued(), { type: 'succeed', at: finishedAt })).toThrow(TaskStateTransitionError)
    expect(() => transitionTask(queued(), { type: 'enter-commit', at: startedAt })).toThrow(TaskStateTransitionError)
    expect(() => transitionTask(queued(), { type: 'start', at: '2026-09-02T23:59:59.000Z' })).toThrow(TaskStateTransitionError)
    const complete = transitionTask(running(), { type: 'update-progress', at: startedAt, completedUnits: 10 })
    const terminals = [transitionTask(complete, { type: 'succeed', at: finishedAt }),
      transitionTask(running(), { type: 'fail', at: finishedAt, errorCode: 'IO_FAILED' }),
      transitionTask(transitionTask(running(), { type: 'request-cancel', at: finishedAt }), { type: 'cancel', at: finishedAt })]
    for (const s of terminals) expect(() => transitionTask(s, { type: 'update-progress', at: finishedAt, completedUnits: 10 }))
      .toThrow(TaskStateTransitionError)
  })
  it('进度单调，总量只能固定一次，已知总量完成前不能成功', () => {
    const unknown = transitionTask(createTaskSnapshot({ id: 'task-2', type: 'restore', createdAt }),
      { type: 'start', at: startedAt })
    const s = transitionTask(unknown, { type: 'update-progress', at: startedAt, completedUnits: 2, totalUnits: 5 })
    expect(() => transitionTask(s, { type: 'update-progress', at: startedAt, completedUnits: 1 })).toThrow()
    expect(() => transitionTask(s, { type: 'update-progress', at: startedAt, completedUnits: 3, totalUnits: 6 })).toThrow()
    expect(() => transitionTask(s, { type: 'update-progress', at: startedAt, completedUnits: 6 })).toThrow()
    expect(() => transitionTask(s, { type: 'succeed', at: finishedAt })).toThrow()
  })
  it('拒绝非法初始值和损坏当前快照', () => {
    expect(() => createTaskSnapshot({ id: '../task', type: 'backup', createdAt })).toThrow()
    expect(() => createTaskSnapshot({ id: 'task', type: 'backup', createdAt: 'today' })).toThrow()
    expect(() => transitionTask({ ...queued(), canCancel: false }, { type: 'start', at: startedAt })).toThrow()
  })
  it('拒绝取消确认早于取消请求', () => {
    const cancelling = transitionTask(running(), { type: 'request-cancel', at: finishedAt })
    expect(() => transitionTask(cancelling, { type: 'cancel', at: startedAt })).toThrow(TaskStateTransitionError)
  })
})
