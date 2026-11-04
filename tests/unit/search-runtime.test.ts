// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import type { Book } from '../../src/shared/models'
import { AppError } from '../../src/main/services/errors'
import { createIndexFactSnapshot } from '../../src/main/services/search/index-facts'
import { installTaskShutdownLifecycle } from '../../src/main/services/tasks/shutdown-lifecycle'
import type { LibraryRepositoryContract } from '../../src/main/services/repository-contracts'
import { TaskCoordinator } from '../../src/main/services/tasks/coordinator'
import { SearchMaintenance } from '../../src/main/services/search/maintenance'
import { SearchService } from '../../src/main/services/search/service'
import { combineIndexTaskSources, createSearchRuntime } from '../../src/main/services/search/runtime'

const coordinators: TaskCoordinator[] = [], releases: (() => void)[] = []
afterEach(async () => {
  for (const release of releases.splice(0)) release()
  for (const tasks of coordinators.splice(0)) await tasks.beginShutdown()
  vi.restoreAllMocks()
})
function fixture() {
  const tasks = new TaskCoordinator({ now: () => '2026-10-12T00:00:00.000Z' }); coordinators.push(tasks)
  const bookId = '11111111-1111-4111-8111-111111111111', job = { bookId, contentHash: 'a'.repeat(64) }
  const first = { getTask: vi.fn(() => tasks.get('first')) }, second = { getTask: vi.fn(() => tasks.get('second')) }
  return { tasks, job, first, second, combined: combineIndexTaskSources(tasks, first, second) }
}
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done }); releases.push(resolve)
  return { promise, resolve }
}
describe('导入与维护状态组合', () => {
  it('没有关联只返回 null，类型和当前 job 原样交给两个来源', () => {
    const f = fixture()
    expect(f.combined.getTask(f.job, 'index')).toBeNull()
    expect(f.first.getTask).toHaveBeenCalledWith(f.job, 'index'); expect(f.second.getTask).toHaveBeenCalledWith(f.job, 'index')
  })
  it('同一毫秒提交仍选择较新的协调器工作，不由 provider 顺序决定', () => {
    const f = fixture()
    f.tasks.enqueue({ id: 'second', type: 'index', execute: () => undefined })
    f.tasks.enqueue({ id: 'first', type: 'index', execute: () => undefined })
    expect(f.combined.getTask(f.job, 'index')?.id).toBe('first')
    expect(f.combined.getTask(f.job, 'analyze')).toBeNull()
  })
  it('旧任务较晚完成也不能盖过较新任务；失败可被重建成功取代', async () => {
    const f = fixture(), waiting = deferred()
    f.tasks.enqueue({ id: 'first', type: 'index', execute: async () => { await waiting.promise; throw new Error('private') } })
    f.tasks.enqueue({ id: 'second', type: 'index', execute: () => undefined })
    expect(f.combined.getTask(f.job, 'index')?.id).toBe('second')
    waiting.resolve()
    await vi.waitFor(() => expect(f.tasks.get('second')?.state).toBe('succeeded'))
    expect(f.tasks.get('first')?.state).toBe('failed')
    expect(f.combined.getTask(f.job, 'index')).toMatchObject({ id: 'second', state: 'succeeded' })
  })
  it('较新的导入失败不能被旧维护成功隐藏', async () => {
    const f = fixture()
    f.tasks.enqueue({ id: 'second', type: 'index', execute: () => undefined })
    f.tasks.enqueue({ id: 'first', type: 'index', execute: () => { throw new Error('fail') } })
    await vi.waitFor(() => expect(f.tasks.get('first')?.state).toBe('failed'))
    expect(f.combined.getTask(f.job, 'index')).toMatchObject({ id: 'first', state: 'failed' })
  })
})

describe('应用后台搜索运行时', () => {
  it('SQLite使用同一章节来源并经重查队列启动补扫，重复start不再扫且关闭后忽略提交', async () => {
    const f = fixture(), library = { listIndexBookIds: vi.fn(async () => []) } as unknown as LibraryRepositoryContract
    const chapters = vi.fn(), runtime = createSearchRuntime('unused', library, 'worker-directory', f.tasks, f.first, { chapters })
    const independentScan = vi.spyOn(runtime.maintenance, 'startAll')
    expect(library.listIndexBookIds).not.toHaveBeenCalled(); expect(chapters).not.toHaveBeenCalled()
    runtime.start(); runtime.start()
    await vi.waitFor(() => expect(library.listIndexBookIds).toHaveBeenCalledOnce())
    expect(independentScan).not.toHaveBeenCalled()
    runtime.dispose(); runtime.chaptersCommitted(f.job.bookId); runtime.start()
    await Promise.resolve()
    expect(library.listIndexBookIds).toHaveBeenCalledOnce(); expect(f.tasks.list()).toHaveLength(0)
  })

  function setup() {
    const f = fixture(), library = { listIndexBookIds: vi.fn(async () => []) } as unknown as LibraryRepositoryContract
    const runtime = createSearchRuntime('unused', library, 'worker-directory', f.tasks, f.first)
    return { ...f, library, runtime }
  }
  it('组装不读书库或启动后台工作，首次 start 非阻塞且只启动一次', async () => {
    const f = setup(), waiting = deferred(), start = vi.spyOn(f.runtime.maintenance, 'startAll').mockImplementation(() => ({
      done: waiting.promise.then(() => ({ state: 'completed', visited: 0, succeeded: 0, failed: 0, unsupported: 0, cancelled: 0 })), cancel: () => undefined,
    }))
    expect(f.library.listIndexBookIds).not.toHaveBeenCalled()
    expect(f.runtime.start()).toBeUndefined(); f.runtime.start()
    expect(start).toHaveBeenCalledOnce(); expect(start).toHaveBeenCalledWith('check')
    f.runtime.dispose(); waiting.resolve()
  })
  it.each(['throw', 'reject'] as const)('后台 %s 不使启动抛出或发生未处理拒绝', async (mode) => {
    const f = setup(), failure = new Error('private background failure')
    vi.spyOn(f.runtime.maintenance, 'startAll').mockImplementation(() => {
      if (mode === 'throw') throw failure
      return { done: Promise.reject(failure), cancel: () => undefined }
    })
    expect(() => f.runtime.start()).not.toThrow()
    await Promise.resolve(); f.runtime.dispose()
  })
  it('关闭先停止后台调度再关闭查询，重复关闭与晚到 start 不启动任务', () => {
    const f = setup(), order: string[] = []
    const original = SearchMaintenance.prototype.dispose, query = SearchService.prototype.dispose
    vi.spyOn(f.runtime.maintenance, 'dispose').mockImplementation(() => { order.push('maintenance'); original.call(f.runtime.maintenance) })
    vi.spyOn(f.runtime.service, 'dispose').mockImplementation(() => { order.push('query'); query.call(f.runtime.service) })
    const start = vi.spyOn(f.runtime.maintenance, 'startAll')
    f.runtime.dispose(); f.runtime.dispose(); f.runtime.start()
    expect(order).toEqual(['maintenance', 'query']); expect(start).not.toHaveBeenCalled()
    expect(f.tasks.list()).toHaveLength(0)
  })
})

describe('维护与应用关闭的实际协调器集成', () => {
  it.each(['computing', 'committing'] as const)('退出等待 %s 安全结束才关闭事实库', async (phase) => {
    const f = fixture(), waiting = deferred(), order: string[] = []
    const facts = createIndexFactSnapshot({ id: f.job.bookId, format: 'txt', title: '样书', contentHash: f.job.contentHash, contentLength: 10, deletedAt: null })
    const maintenance = new SearchMaintenance('unused', {
      getIndexFactSnapshot: () => facts, listIndexBookIds: async () => [facts.id],
      getForImportRecovery: async (): Promise<Book> => { throw new Error('Not needed for lifecycle fault injection') },
    }, 'unused-worker', f.tasks, { rebuild: async (_job, context) => {
      if (phase === 'committing') expect(context.enterCommit()).toBe(true)
      else await new Promise<void>((resolve) => context.signal.addEventListener('abort', () => resolve(), { once: true }))
      await waiting.promise
      order.push('worker-stopped')
      if (phase === 'computing') { expect(context.signal.aborted).toBe(true); throw new AppError('CANCELLED', '取消') }
      expect(context.signal.aborted).toBe(false)
      expect(context.reportProgress({ completedUnits: 6, totalUnits: 6 })).toBe(true)
      expect(context.enterFinalize()).toBe(true)
    } })
    const batch = maintenance.startAll('rebuild'), app = Object.assign(new EventEmitter(), { quit: vi.fn() })
    installTaskShutdownLifecycle(app as never, f.tasks, {
      closeSearch: () => { order.push('stop-maintenance'); maintenance.dispose() },
      closeTaskIpc: () => { order.push('task-ipc') }, closeRepositories: () => { order.push('repositories') },
      closeStorage: () => { order.push('storage') },
    })
    await vi.waitFor(() => expect(f.tasks.list()[0]?.phase).toBe(phase))
    app.emit('before-quit', { preventDefault: vi.fn() })
    await Promise.resolve()
    expect(order).toEqual(['stop-maintenance']); expect(app.quit).not.toHaveBeenCalled()
    waiting.resolve(); await batch.done
    await vi.waitFor(() => expect(app.quit).toHaveBeenCalledOnce())
    expect(order).toEqual(['stop-maintenance', 'worker-stopped', 'task-ipc', 'repositories', 'storage'])
    expect(f.tasks.list()[0]?.state).toBe(phase === 'computing' ? 'cancelled' : 'succeeded')
  })
})
