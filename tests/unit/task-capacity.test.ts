// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import {
  MAX_RETAINED_TASK_SNAPSHOTS,
  DuplicateTaskIdError,
  TaskCoordinator,
  TaskCoordinatorCapacityError,
  TaskCoordinatorInputError,
  type TaskExecutionContext,
} from '../../src/main/services/tasks/coordinator'
import { MAX_SERIALIZED_TASK_SNAPSHOT_BYTES } from '../../src/shared/domain'
import { MAX_TASK_SNAPSHOTS_EVENT_BYTES } from '../../src/shared/validation'

const flush = async () => { for (let turn = 0; turn < 12; turn += 1) await Promise.resolve() }
const deferred = () => {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}
const clock = () => {
  let tick = 0
  return () => new Date(Date.UTC(2026, 8, 3, 0, 0, 0, tick++)).toISOString()
}

describe('任务容量与近期历史', () => {
  it('固定窗口为 63 条且为每条最坏快照、分隔符和 envelope 保留足够预算', () => {
    expect(MAX_RETAINED_TASK_SNAPSHOTS).toBe(63)
    expect(MAX_RETAINED_TASK_SNAPSHOTS * (MAX_SERIALIZED_TASK_SNAPSHOT_BYTES + 1) + 1024)
      .toBeLessThanOrEqual(MAX_TASK_SNAPSHOTS_EVENT_BYTES)
  })

  it('窗口未满保留全部终态，满额后按终态完成时间回收而非创建时间', async () => {
    const coordinator = new TaskCoordinator({ capacity: 2, now: clock() }), gate = deferred()
    coordinator.enqueue({ id: 'created-first-finished-last', type: 'restore', execute: async () => gate.promise })
    for (let index = 0; index < MAX_RETAINED_TASK_SNAPSHOTS - 1; index += 1) {
      coordinator.enqueue({ id: `history-${index}`, type: 'index', execute: () => undefined })
      await flush()
    }
    expect(coordinator.list()).toHaveLength(MAX_RETAINED_TASK_SNAPSHOTS)
    expect(coordinator.get('history-0')).toMatchObject({ state: 'succeeded' })
    gate.resolve(); await flush()
    coordinator.enqueue({ id: 'fresh', type: 'backup', execute: () => undefined })
    expect(coordinator.get('history-0')).toBeNull()
    expect(coordinator.get('created-first-finished-last')).toMatchObject({ state: 'succeeded' })
    expect(coordinator.get('history-1')).toMatchObject({ state: 'succeeded' })
    expect(coordinator.list()).toHaveLength(MAX_RETAINED_TASK_SNAPSHOTS)
    await flush()
    for (let index = 1; index < MAX_RETAINED_TASK_SNAPSHOTS; index += 1) {
      coordinator.enqueue({ id: `new-${index}`, type: 'backup', execute: () => undefined })
      await flush()
    }
    expect(coordinator.list()).toHaveLength(MAX_RETAINED_TASK_SNAPSHOTS)
    expect(coordinator.get('created-first-finished-last')).toBeNull()
    expect(coordinator.get('fresh')).toMatchObject({ state: 'succeeded' })
  })

  it('新任务非法或重复时不回收已有终态、发布通知或调用 runner', async () => {
    const coordinator = new TaskCoordinator({ now: clock() })
    for (let index = 0; index < MAX_RETAINED_TASK_SNAPSHOTS; index += 1) {
      coordinator.enqueue({ id: `existing-${index}`, type: 'index', execute: () => undefined })
      await flush()
    }
    const before = coordinator.list(), listener = vi.fn(), runner = vi.fn()
    const unsubscribe = coordinator.subscribe(listener); listener.mockClear()
    expect(() => coordinator.enqueue({ id: 'invalid', type: 'index', totalUnits: -1, execute: runner }))
      .toThrow(TaskCoordinatorInputError)
    expect(() => coordinator.enqueue({ id: 'existing-0', type: 'index', execute: runner }))
      .toThrow(DuplicateTaskIdError)
    expect(() => coordinator.enqueue(Object.defineProperty({ id: 'poisoned', type: 'index', execute: runner },
      'totalUnits', { get() { throw new Error('private source') } }) as never)).toThrow(TaskCoordinatorInputError)
    await flush()
    expect(coordinator.list()).toEqual(before)
    expect(listener).not.toHaveBeenCalled(); expect(runner).not.toHaveBeenCalled()
    unsubscribe()
  })

  it('满额全活跃时以稳定错误背压且保留所有计算、提交、收尾、取消中及排队任务', async () => {
    const coordinator = new TaskCoordinator({ capacity: 4, now: clock() }), gate = deferred()
    const contexts = new Map<string, TaskExecutionContext>()
    const runner = vi.fn()
    for (const id of ['computing', 'committing', 'finalizing', 'cancelling']) {
      coordinator.enqueue({ id, type: 'analyze', execute: async (context) => { contexts.set(id, context); await gate.promise } })
    }
    for (let index = 4; index < MAX_RETAINED_TASK_SNAPSHOTS; index += 1) {
      coordinator.enqueue({ id: `queued-${index}`, type: 'index', execute: runner })
    }
    await flush()
    expect(contexts.get('committing')!.enterCommit()).toBe(true)
    expect(contexts.get('finalizing')!.enterFinalize()).toBe(true)
    expect(coordinator.cancel('cancelling')).toBe(true)
    const before = coordinator.list(), listener = vi.fn()
    const unsubscribe = coordinator.subscribe(listener); listener.mockClear()
    let rejected: unknown
    try { coordinator.enqueue({ id: 'over-capacity', type: 'backup', execute: runner }) } catch (error) { rejected = error }
    expect(rejected).toBeInstanceOf(TaskCoordinatorCapacityError)
    expect(rejected).toMatchObject({ code: 'RESOURCE_EXHAUSTED' })
    expect(coordinator.get('over-capacity')).toBeNull()
    expect(coordinator.list()).toEqual(before)
    expect(listener).not.toHaveBeenCalled(); expect(runner).not.toHaveBeenCalled()
    expect(contexts.get('computing')!.signal.aborted).toBe(false)
    expect(contexts.get('committing')!.signal.aborted).toBe(false)
    expect(contexts.get('finalizing')!.signal.aborted).toBe(false)
    gate.resolve(); await flush()
    unsubscribe()
    await coordinator.beginShutdown()
  })

  it('回收取消的排队项后同 ID 可重用，旧 queue 条目不会让它插队', async () => {
    const coordinator = new TaskCoordinator({ now: clock() }), gate = deferred(), starts: string[] = []
    const cancelledRunner = vi.fn()
    coordinator.enqueue({ id: 'blocker', type: 'backup', execute: async () => { starts.push('blocker'); await gate.promise } })
    coordinator.enqueue({ id: 'reusable', type: 'index', execute: cancelledRunner })
    coordinator.enqueue({ id: 'following', type: 'index', execute: () => { starts.push('following') } })
    await flush()
    expect(coordinator.cancel('reusable')).toBe(true)
    for (let index = 3; index < MAX_RETAINED_TASK_SNAPSHOTS; index += 1) {
      coordinator.enqueue({ id: `filler-${index}`, type: 'index', execute: () => { starts.push(`filler-${index}`) } })
    }
    coordinator.enqueue({ id: 'after-window', type: 'index', execute: () => { starts.push('after-window') } })
    expect(coordinator.get('reusable')).toBeNull()
    expect(coordinator.cancel('filler-3')).toBe(true)
    coordinator.enqueue({ id: 'reusable', type: 'index', execute: () => { starts.push('reused') } })
    expect(coordinator.list()).toHaveLength(MAX_RETAINED_TASK_SNAPSHOTS)
    gate.resolve()
    for (let turn = 0; turn < MAX_RETAINED_TASK_SNAPSHOTS; turn += 1) await flush()
    expect(cancelledRunner).not.toHaveBeenCalled()
    expect(starts).toEqual(['blocker', 'following',
      ...Array.from({ length: MAX_RETAINED_TASK_SNAPSHOTS - 4 }, (_, index) => `filler-${index + 4}`),
      'after-window', 'reused'])
    expect(coordinator.get('reusable')).toMatchObject({ state: 'succeeded' })
  })

  it('反复排队取消与回收保持有界窗口，仍可继续调度和正常关闭', async () => {
    const coordinator = new TaskCoordinator({ now: clock() }), gate = deferred(), cancelledRunner = vi.fn()
    coordinator.enqueue({ id: 'blocker', type: 'backup', execute: async () => gate.promise })
    await flush()
    for (let index = 0; index < MAX_RETAINED_TASK_SNAPSHOTS * 3; index += 1) {
      const id = `cancelled-${index}`
      coordinator.enqueue({ id, type: 'index', execute: cancelledRunner })
      expect(coordinator.cancel(id)).toBe(true)
      expect(coordinator.list().length).toBeLessThanOrEqual(MAX_RETAINED_TASK_SNAPSHOTS)
    }
    const nextRunner = vi.fn()
    coordinator.enqueue({ id: 'next', type: 'index', execute: nextRunner })
    gate.resolve(); await flush()
    expect(cancelledRunner).not.toHaveBeenCalled()
    expect(nextRunner).toHaveBeenCalledOnce()
    await expect(coordinator.beginShutdown()).resolves.toMatchObject({ status: 'completed' })
  })
})
