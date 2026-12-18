// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Book } from '../../src/shared/models'
import { AppError } from '../../src/main/services/errors'
import type { PostImportProcessor } from '../../src/main/services/import/post-processing-queue'
import { TaskCoordinator, TaskCoordinatorCapacityError, MAX_RETAINED_TASK_SNAPSHOTS } from '../../src/main/services/tasks/coordinator'
import { createIndexFactSnapshot, MAX_INDEX_BOOK_PAGE } from '../../src/main/services/search/index-facts'
import { SearchMaintenance } from '../../src/main/services/search/maintenance'
import type { CacheFile } from '../../src/main/services/search/cache-files'
import type { verifyPublishedSearchCache } from '../../src/main/services/search/verify-cache'

const id = (index: number) => `${index.toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`
const healthy = {} as CacheFile // Verification output is opaque to the scheduler.
const instances: { maintenance: SearchMaintenance; tasks: TaskCoordinator }[] = []
const releases: (() => void)[] = []
function gate() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  releases.push(resolve)
  return { promise, resolve }
}
afterEach(async () => {
  for (const release of releases.splice(0)) release()
  for (const { maintenance, tasks } of instances.splice(0)) { maintenance.dispose(); await tasks.beginShutdown() }
})
function fixture(count = 1) {
  const facts = new Map(Array.from({ length: count }, (_, index) => {
    const value = createIndexFactSnapshot({ id: id(index + 1), format: 'txt', title: `标题${index}`, contentHash: 'a'.repeat(64), contentLength: 10, deletedAt: null })
    return [value.id, value] as const
  }))
  const library = {
    getIndexFactSnapshot: vi.fn((bookId: string) => {
      const value = facts.get(bookId)
      if (!value) throw new AppError('BOOK_NOT_FOUND', '缺失')
      return value
    }),
    getForImportRecovery: vi.fn(async (): Promise<Book> => { throw new Error('Not used by isolated scheduler tests') }),
    listIndexBookIds: vi.fn(async (after: string | null, limit: number) => [...facts.keys()].sort().filter((key) => key > (after ?? '')).slice(0, limit)),
  }
  const verify = vi.fn<typeof verifyPublishedSearchCache>().mockResolvedValue(healthy)
  const rebuild = vi.fn<PostImportProcessor>().mockImplementation(async (_job, context) => {
    if (!context.reportProgress({ completedUnits: 0, totalUnits: 6 }) || !context.enterCommit() ||
      !context.reportProgress({ completedUnits: 6, totalUnits: 6 }) || !context.enterFinalize()) throw new Error('Invalid context')
  })
  const tasks = new TaskCoordinator(), maintenance = new SearchMaintenance('unused', library, 'unused-worker', tasks, { verify, rebuild })
  instances.push({ maintenance, tasks })
  const terminal = async (taskId: string) => {
    await vi.waitFor(() => expect(tasks.get(taskId)?.finishedAt).not.toBeNull())
    return tasks.get(taskId)!
  }
  return { facts, library, verify, rebuild, tasks, maintenance, terminal }
}

describe('Main 索引维护调度', () => {
  it.each(['check', 'rebuild'] as const)('%s 真实阶段不回退，关联当前书/hash 的任务', async (mode) => {
    const f = fixture(), progress: number[] = []
    f.verify.mockImplementation(async (_root, _worker, _book, _signal, report) => { for (let phase = 0; phase <= 3; phase++) report?.(phase, 3); return null })
    f.tasks.subscribe((tasks) => { const task = tasks.find((value) => value.type === 'index'); if (task) progress.push(task.completedUnits) })
    const task = f.maintenance.enqueue(id(1), mode)
    expect(f.maintenance.getTask({ bookId: id(1), contentHash: 'a'.repeat(64) }, 'index')?.id).toBe(task.id)
    expect(f.maintenance.getTask({ bookId: id(1), contentHash: 'b'.repeat(64) }, 'index')).toBeNull()
    expect(f.maintenance.getTask({ bookId: id(1), contentHash: 'a'.repeat(64) }, 'analyze')).toBeNull()
    expect(await f.terminal(task.id)).toMatchObject({ state: 'succeeded', totalUnits: 9, completedUnits: 9 })
    expect(progress).toEqual([...progress].sort((a, b) => a - b))
    expect(f.rebuild).toHaveBeenCalledOnce(); expect(f.verify).toHaveBeenCalledTimes(mode === 'check' ? 1 : 0)
  })
  it('健康检查不重建，不进入提交阶段', async () => {
    const f = fixture(), phases: string[] = []
    f.tasks.subscribe((tasks) => { if (tasks[0]) phases.push(tasks[0].phase) })
    const task = f.maintenance.enqueue(id(1), 'check')
    expect((await f.terminal(task.id)).state).toBe('succeeded')
    expect(f.rebuild).not.toHaveBeenCalled(); expect(phases).not.toContain('committing')
    expect(f.verify.mock.calls[0]![2]).toEqual(f.facts.get(id(1)))
  })
  it('失败只返回固定错误摘要，后续单书重试成功', async () => {
    const f = fixture(); f.rebuild.mockRejectedValueOnce(new Error('private body C:\\secret\\book.txt'))
    const first = f.maintenance.enqueue(id(1))
    expect(await f.terminal(first.id)).toMatchObject({ state: 'failed', errorCode: 'WORKER_FAILED', message: '任务执行失败' })
    expect(JSON.stringify(f.tasks.list())).not.toMatch(/private|secret/)
    const second = f.maintenance.enqueue(id(1))
    expect(second.id).not.toBe(first.id); expect((await f.terminal(second.id)).state).toBe('succeeded')
  })
  it('相同工作去重；强制重建不能被正在检查的工作冒充', async () => {
    const f = fixture(), waiting = gate(); f.verify.mockImplementation(async () => { await waiting.promise; return healthy })
    const task = f.maintenance.enqueue(id(1), 'check')
    expect(f.maintenance.enqueue(id(1), 'check').id).toBe(task.id)
    expect(() => f.maintenance.enqueue(id(1), 'rebuild')).toThrow(TaskCoordinatorCapacityError)
    waiting.resolve(); await f.terminal(task.id)
    const rebuild = f.maintenance.enqueue(id(1))
    expect(f.maintenance.enqueue(id(1), 'check').id).toBe(rebuild.id)
    await f.terminal(rebuild.id); expect(f.rebuild).toHaveBeenCalledOnce()
  })
  it.each(['success', 'failure'] as const)('检查 %s 后事实变更，拒绝过期证明且不修复事实', async (outcome) => {
    const f = fixture()
    f.verify.mockImplementation(async () => {
      f.facts.set(id(1), createIndexFactSnapshot({ ...f.facts.get(id(1))!, title: '更晚标题' }))
      if (outcome === 'failure') throw new Error('damaged')
      return healthy
    })
    const task = f.maintenance.enqueue(id(1), 'check')
    expect((await f.terminal(task.id)).state).toBe('failed'); expect(f.rebuild).not.toHaveBeenCalled()
    expect(f.facts.get(id(1))!.title).toBe('更晚标题')
  })
  it('移入回收站只取消目标书当前的维护任务', async () => {
    const f = fixture(), waiting = gate()
    f.verify.mockImplementation(async () => { await waiting.promise; return healthy })
    const task = f.maintenance.enqueue(id(1), 'check')
    await vi.waitFor(() => expect(f.verify).toHaveBeenCalledOnce())
    f.maintenance.cancelForTrash(id(2))
    expect(f.tasks.get(task.id)?.state).toBe('running')
    f.maintenance.cancelForTrash(id(1))
    waiting.resolve()
    expect((await f.terminal(task.id)).state).toBe('cancelled')
    expect(f.rebuild).not.toHaveBeenCalled()
  })
  it('章节检查过程中修订变化时拒绝旧证明，不启动重建', async () => {
    const f = fixture()
    f.maintenance.dispose()
    let revision = '1'.repeat(64)
    const chapters = () => ({ bookId: id(1), contentHash: 'a'.repeat(64), contentLength: 10,
      state: 'ready' as const, generation: '11111111-1111-4111-8111-111111111111', revision, documents: [] })
    const maintenance = new SearchMaintenance('unused', f.library, 'unused-worker', f.tasks,
      { verify: f.verify, rebuild: f.rebuild, chapters })
    instances.push({ maintenance, tasks: f.tasks })
    f.verify.mockImplementation(async (_root, _worker, _facts, _signal, _progress, captured) => {
      expect(captured?.revision).toBe('1'.repeat(64))
      revision = '2'.repeat(64)
      return healthy
    })
    const task = maintenance.enqueue(id(1), 'check')
    expect((await f.terminal(task.id)).state).toBe('failed')
    expect(f.rebuild).not.toHaveBeenCalled()
  })
  it('取消检查不是损坏重建信号，计算取消后重试可用', async () => {
    const f = fixture()
    f.verify.mockImplementation(async (_root, _worker, _book, signal) => {
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
      throw new AppError('CANCELLED', '取消')
    })
    const task = f.maintenance.enqueue(id(1), 'check')
    await vi.waitFor(() => expect(f.verify).toHaveBeenCalledOnce())
    expect(f.tasks.cancel(task.id)).toBe(true)
    expect((await f.terminal(task.id)).state).toBe('cancelled'); expect(f.rebuild).not.toHaveBeenCalled()
    f.verify.mockResolvedValue(healthy)
    expect((await f.terminal(f.maintenance.enqueue(id(1), 'check').id)).state).toBe('succeeded')
  })
  it('排队期间格式变化不被当作 TXT 健康索引', async () => {
    const f = fixture(), task = f.maintenance.enqueue(id(1), 'check')
    f.facts.set(id(1), createIndexFactSnapshot({ ...f.facts.get(id(1))!, format: 'pdf' }))
    expect((await f.terminal(task.id)).state).toBe('failed')
    expect(f.verify).not.toHaveBeenCalled(); expect(f.rebuild).not.toHaveBeenCalled()
  })
  it.each(['../escape', '', 'bad-uuid'])('拒绝无效 bookId %s', (bookId) => {
    const f = fixture(); expect(() => f.maintenance.enqueue(bookId)).toThrow()
    expect(f.library.getIndexFactSnapshot).not.toHaveBeenCalled(); expect(f.tasks.list()).toHaveLength(0)
  })
  it('无效 mode 与已关闭入口不分配任务', () => {
    const f = fixture()
    expect(() => f.maintenance.enqueue(id(1), 'unknown' as never)).toThrow()
    expect(() => f.maintenance.startAll('unknown' as never)).toThrow()
    f.maintenance.dispose(); f.maintenance.dispose()
    expect(() => f.maintenance.enqueue(id(1))).toThrow(); expect(() => f.maintenance.startAll()).toThrow()
    expect(f.tasks.list()).toHaveLength(0)
  })
})

describe('Main 全库维护批次', () => {
  it('超过分页/任务窗口的书库逐书调度，失败及未支持格式独立计数，不占用父任务槽位', async () => {
    const f = fixture(270), maxSnapshots: number[] = [], activeCounts: number[] = []
    f.facts.set(id(2), createIndexFactSnapshot({ ...f.facts.get(id(2))!, format: 'epub' }))
    f.facts.set(id(3), createIndexFactSnapshot({ ...f.facts.get(id(3))!, deletedAt: '2026-10-12T00:00:00.000Z' }))
    f.library.getIndexFactSnapshot.mockImplementation((bookId) => {
      if (bookId === id(4)) throw new AppError('STORAGE_FAILED', 'bad facts')
      return f.facts.get(bookId)!
    })
    f.verify.mockRejectedValueOnce(new Error('bad cache')); f.rebuild.mockRejectedValueOnce(new Error('cannot repair'))
    f.tasks.subscribe((tasks) => { maxSnapshots.push(tasks.length); activeCounts.push(tasks.filter((task) => task.finishedAt === null).length) })
    const batch = f.maintenance.startAll()
    expect(() => f.maintenance.startAll()).toThrow(TaskCoordinatorCapacityError)
    expect(await batch.done).toEqual({ state: 'completed', visited: 270, succeeded: 267, failed: 2, unsupported: 1, cancelled: 0 })
    expect(Math.max(...maxSnapshots)).toBeLessThanOrEqual(MAX_RETAINED_TASK_SNAPSHOTS)
    expect(Math.max(...activeCounts)).toBeLessThanOrEqual(1)
    expect(f.library.listIndexBookIds.mock.calls).toEqual([[null, MAX_INDEX_BOOK_PAGE], [id(128), MAX_INDEX_BOOK_PAGE], [id(256), MAX_INDEX_BOOK_PAGE], [id(270), MAX_INDEX_BOOK_PAGE]])
    expect(f.maintenance.getTask({ bookId: id(1), contentHash: 'a'.repeat(64) }, 'index')).toBeNull()
    expect(f.maintenance.getTask({ bookId: id(270), contentHash: 'a'.repeat(64) }, 'index')?.state).toBe('succeeded')
    expect(Object.isFrozen(await batch.done)).toBe(true)
    expect((await f.maintenance.startAll().done).visited).toBe(270)
  })
  it('任务窗口全满时订阅等待容量，不丢书或自旋，恢复后完成', async () => {
    const f = fixture(), blocked = gate()
    for (let index = 0; index < MAX_RETAINED_TASK_SNAPSHOTS; index++) {
      f.tasks.enqueue({ id: randomUUID(), type: 'analyze', execute: () => blocked.promise })
    }
    const batch = f.maintenance.startAll(); await vi.waitFor(() => expect(f.library.listIndexBookIds).toHaveBeenCalledOnce())
    expect(f.verify).not.toHaveBeenCalled(); expect(f.tasks.list()).toHaveLength(MAX_RETAINED_TASK_SNAPSHOTS)
    blocked.resolve()
    expect(await batch.done).toMatchObject({ state: 'completed', visited: 1, succeeded: 1 })
  })
  it('等待容量时取消可立即结束，不取消别人的任务', async () => {
    const f = fixture(), blocked = gate()
    for (let index = 0; index < MAX_RETAINED_TASK_SNAPSHOTS; index++) f.tasks.enqueue({ id: randomUUID(), type: 'analyze', execute: () => blocked.promise })
    const batch = f.maintenance.startAll(); await vi.waitFor(() => expect(f.library.listIndexBookIds).toHaveBeenCalledOnce())
    batch.cancel(); batch.cancel()
    expect(await batch.done).toMatchObject({ state: 'cancelled', visited: 1, cancelled: 1 })
    expect(f.tasks.list().some((task) => task.state === 'cancelled' || task.state === 'cancelling')).toBe(false)
  })
  it('计算期取消当前子任务，等其安全退出后停止下一本', async () => {
    const f = fixture(3)
    f.verify.mockImplementation(async (_root, _worker, _book, signal) => {
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
      throw new AppError('CANCELLED', '取消')
    })
    const batch = f.maintenance.startAll(); await vi.waitFor(() => expect(f.verify).toHaveBeenCalledOnce())
    batch.cancel()
    expect(await batch.done).toEqual({ state: 'cancelled', visited: 1, succeeded: 0, failed: 0, unsupported: 0, cancelled: 1 })
    expect(f.tasks.list()[0]!.state).toBe('cancelled'); expect(f.rebuild).not.toHaveBeenCalled()
  })
  it('提交期间批次取消等待当前提交，不启动下一本', async () => {
    const f = fixture(3), committing = gate()
    f.rebuild.mockImplementation(async (_job, context) => {
      expect(context.enterCommit()).toBe(true); await committing.promise
      expect(context.signal.aborted).toBe(false)
      expect(context.reportProgress({ completedUnits: 6, totalUnits: 6 })).toBe(true)
      expect(context.enterFinalize()).toBe(true)
    })
    const batch = f.maintenance.startAll('rebuild'); let finished = false
    void batch.done.then(() => { finished = true })
    await vi.waitFor(() => expect(f.tasks.list()[0]?.phase).toBe('committing'))
    batch.cancel(); await Promise.resolve(); expect(finished).toBe(false)
    committing.resolve()
    expect(await batch.done).toMatchObject({ state: 'cancelled', visited: 1, succeeded: 1, cancelled: 0 })
    expect(f.rebuild).toHaveBeenCalledOnce()
  })
  it('关闭取消自己拥有的排队任务及批次，但不取消其他业务任务', async () => {
    const f = fixture(3), other = gate(), otherId = randomUUID()
    f.tasks.enqueue({ id: otherId, type: 'import', execute: () => other.promise })
    const single = f.maintenance.enqueue(id(3)), batch = f.maintenance.startAll()
    await vi.waitFor(() => expect(f.tasks.list()).toHaveLength(3))
    f.maintenance.dispose()
    expect(await batch.done).toMatchObject({ state: 'cancelled' })
    expect(f.tasks.get(single.id)?.state).toBe('cancelled')
    expect(f.tasks.get(otherId)?.state).toBe('running')
  })
  it.each(['duplicate', 'reverse', 'escape', 'oversize'] as const)('拒绝异常分页 %s，不能死循环或调度未验证 ID', async (mode) => {
    const f = fixture(3)
    f.library.listIndexBookIds.mockResolvedValue(mode === 'duplicate' ? [id(1), id(1)] : mode === 'reverse' ? [id(2), id(1)] :
      mode === 'escape' ? ['../escape'] : Array.from({ length: MAX_INDEX_BOOK_PAGE + 1 }, (_, i) => id(i + 1)))
    expect(await f.maintenance.startAll().done).toMatchObject({ state: 'failed', visited: 0 })
    expect(f.tasks.list()).toHaveLength(0)
  })
  it('空书库正常完成；枚举读取失败保留失败而非空成功', async () => {
    const f = fixture(0)
    expect(await f.maintenance.startAll().done).toMatchObject({ state: 'completed', visited: 0 })
    f.library.listIndexBookIds.mockRejectedValue(new Error('private storage'))
    expect(await f.maintenance.startAll().done).toMatchObject({ state: 'failed', visited: 0 })
    expect(f.tasks.list()).toHaveLength(0)
  })
  it('启动后立即取消不读取事实，不启动任何子任务', async () => {
    const f = fixture(3), batch = f.maintenance.startAll(); batch.cancel()
    expect(await batch.done).toEqual({ state: 'cancelled', visited: 0, succeeded: 0, failed: 0, unsupported: 0, cancelled: 0 })
    expect(f.library.listIndexBookIds).not.toHaveBeenCalled(); expect(f.library.getIndexFactSnapshot).not.toHaveBeenCalled()
    expect(f.tasks.list()).toHaveLength(0)
  })
})
