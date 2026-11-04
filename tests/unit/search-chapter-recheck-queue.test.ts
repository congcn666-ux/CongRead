// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Book } from '../../src/shared/models'
import { TaskCoordinator, TaskCoordinatorCapacityError, MAX_RETAINED_TASK_SNAPSHOTS } from '../../src/main/services/tasks/coordinator'
import { createIndexFactSnapshot } from '../../src/main/services/search/index-facts'
import { ChapterSearchRecheckQueue, MAX_PENDING_CHAPTER_RECHECKS } from '../../src/main/services/search/chapter-recheck-queue'
import { SearchMaintenance } from '../../src/main/services/search/maintenance'
import type { verifyPublishedSearchCache } from '../../src/main/services/search/verify-cache'
import type { PostImportProcessor } from '../../src/main/services/import/post-processing-queue'
import type { CacheFile } from '../../src/main/services/search/cache-files'

const id = (index: number) => `${index.toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`
const releases: (() => void)[] = [], cleanup: (() => Promise<void>)[] = []
function gate() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done }); releases.push(resolve)
  return { promise, resolve }
}
afterEach(async () => {
  for (const release of releases.splice(0)) release()
  for (const close of cleanup.splice(0)) await close()
  vi.restoreAllMocks()
})
function fixture(count = 1, retry?: (bookId: string) => Promise<void>) {
  const facts = new Map(Array.from({ length: count }, (_, index) => {
    const value = createIndexFactSnapshot({ id: id(index + 1), format: 'txt', title: '标题',
      contentHash: 'a'.repeat(64), contentLength: 10, deletedAt: null })
    return [value.id, value] as const
  }))
  const library = {
    getIndexFactSnapshot: vi.fn((bookId: string) => {
      const value = facts.get(bookId)
      if (!value) throw new Error('missing book')
      return value
    }),
    getForImportRecovery: async (): Promise<Book> => { throw new Error('unused') },
    listIndexBookIds: vi.fn(async (after: string | null, limit: number) => [...facts.keys()].sort()
      .filter((key) => key > (after ?? '')).slice(0, limit)),
  }
  const tasks = new TaskCoordinator({ capacity: 2 }), importTasks = new Map<string, string>()
  const imports = { getTask: (job: { bookId: string }) => tasks.get(importTasks.get(job.bookId) ?? 'absent') }
  const verify = vi.fn<typeof verifyPublishedSearchCache>().mockResolvedValue({} as CacheFile)
  const rebuild = vi.fn<PostImportProcessor>().mockRejectedValue(new Error('permanent rebuild failure'))
  const maintenance = new SearchMaintenance('unused', library, 'unused', tasks, { verify, rebuild })
  const queue = new ChapterSearchRecheckQueue(library, tasks, imports, maintenance, retry)
  cleanup.push(async () => { queue.dispose(); maintenance.dispose(); await tasks.beginShutdown(); await queue.whenIdle() })
  return { tasks, library, facts, verify, rebuild, maintenance, queue, importTasks }
}
async function flush(queue: ChapterSearchRecheckQueue) { await queue.whenIdle(); await Promise.resolve(); await queue.whenIdle() }

describe('章节提交后的有界搜索重查', () => {
  it('启动前通知合并，索引先完成时只创建一次新检查', async () => {
    const f = fixture()
    f.tasks.enqueue({ id: 'import', type: 'index', execute: () => undefined }); f.importTasks.set(id(1), 'import')
    await vi.waitFor(() => expect(f.tasks.get('import')?.state).toBe('succeeded'))
    for (let n = 0; n < 50; n++) f.queue.notify(id(1))
    expect(f.verify).not.toHaveBeenCalled()
    f.queue.start(); await flush(f.queue)
    expect(f.verify).toHaveBeenCalledOnce(); expect(f.tasks.list()).toHaveLength(2)
    expect(f.tasks.list()[1]?.state).toBe('succeeded')
  })

  it.each(['failed', 'cancelled'] as const)('分析先完成时等待真实导入索引，%s 后才复查', async (outcome) => {
    const f = fixture(), waiting = gate()
    f.tasks.enqueue({ id: 'import', type: 'index', execute: async () => { await waiting.promise; throw new Error('old revision') } })
    f.importTasks.set(id(1), 'import'); f.queue.start(); f.queue.notify(id(1))
    await vi.waitFor(() => expect(f.tasks.get('import')?.state).toBe('running'))
    expect(f.verify).not.toHaveBeenCalled(); expect(f.tasks.list()).toHaveLength(1)
    if (outcome === 'cancelled') expect(f.tasks.cancel('import')).toBe(true)
    waiting.resolve(); await flush(f.queue)
    expect(f.tasks.get('import')?.state).toBe(outcome); expect(f.verify).toHaveBeenCalledOnce()
  })

  it('已有维护正在验证时等待结束，提交通知不会被旧检查的成功吞掉', async () => {
    const f = fixture(), waiting = gate()
    f.verify.mockImplementationOnce(async () => { await waiting.promise; return {} as CacheFile })
    const previous = f.maintenance.enqueue(id(1), 'check')
    f.queue.start(); f.queue.notify(id(1))
    await vi.waitFor(() => expect(f.verify).toHaveBeenCalledOnce())
    expect(f.tasks.list()).toHaveLength(1)
    waiting.resolve(); await flush(f.queue)
    expect(f.tasks.get(previous.id)?.state).toBe('succeeded'); expect(f.verify).toHaveBeenCalledTimes(2)
  })

  it('协调器满额时只挂一个等待监听，容量释放后本次运行继续', async () => {
    const f = fixture(), waiting = gate()
    for (let n = 0; n < MAX_RETAINED_TASK_SNAPSHOTS; n++) f.tasks.enqueue({ id: `busy-${n}`, type: 'thumbnail', execute: () => waiting.promise })
    let listeners = 0, peak = 0
    const original = f.tasks.subscribe.bind(f.tasks)
    vi.spyOn(f.tasks, 'subscribe').mockImplementation((listener) => {
      listeners++; peak = Math.max(peak, listeners)
      const unsubscribe = original(listener)
      return () => { listeners--; unsubscribe() }
    })
    f.queue.start(); f.queue.notify(id(1))
    await vi.waitFor(() => expect(listeners).toBe(1))
    expect(f.verify).not.toHaveBeenCalled()
    waiting.resolve(); await flush(f.queue)
    expect(f.verify).toHaveBeenCalledOnce(); expect(listeners).toBe(0); expect(peak).toBe(1)
  })

  it('重查期间多次提交合并为下一轮，读取后来的事实', async () => {
    const f = fixture(), waiting = gate(), seen: number[] = []
    let generation = 1
    f.verify.mockImplementation(async () => { seen.push(generation); if (seen.length === 1) await waiting.promise; return {} as CacheFile })
    f.queue.start(); f.queue.notify(id(1))
    await vi.waitFor(() => expect(seen).toEqual([1]))
    generation = 2
    for (let n = 0; n < 100; n++) f.queue.notify(id(1))
    waiting.resolve(); await flush(f.queue)
    expect(seen).toEqual([1, 2])
  })

  it.each(['complete', 'dispose'] as const)('旧正文修订的维护占用书籍时等待真实快照变化，%s 后清理监听', async (outcome) => {
    const f = fixture(), waiting = gate()
    f.verify.mockImplementationOnce(async () => { await waiting.promise; return {} as CacheFile })
    const previous = f.maintenance.enqueue(id(1), 'check')
    await vi.waitFor(() => expect(f.verify).toHaveBeenCalledOnce())
    f.facts.set(id(1), createIndexFactSnapshot({ ...f.facts.get(id(1))!, contentHash: 'b'.repeat(64) }))
    const originalEnqueue = f.maintenance.enqueue.bind(f.maintenance)
    let attempts = 0, listeners = 0
    const enqueue = vi.spyOn(f.maintenance, 'enqueue').mockImplementation((...args) => {
      // Bound the old implementation's microtask loop so the regression fails without hanging Vitest.
      if (++attempts > 8) throw new Error('capacity retry spun without a task snapshot change')
      return originalEnqueue(...args)
    })
    const originalSubscribe = f.tasks.subscribe.bind(f.tasks)
    vi.spyOn(f.tasks, 'subscribe').mockImplementation((listener) => {
      listeners++
      const unsubscribe = originalSubscribe(listener)
      return () => { listeners--; unsubscribe() }
    })
    f.queue.start(); f.queue.notify(id(1))
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(enqueue).toHaveBeenCalledOnce(); expect(listeners).toBe(1)
    expect(f.tasks.get(previous.id)?.state).toBe('running')
    if (outcome === 'dispose') {
      f.queue.dispose(); await flush(f.queue)
      expect(listeners).toBe(0); expect(enqueue).toHaveBeenCalledOnce()
      waiting.resolve()
    } else {
      waiting.resolve(); await flush(f.queue)
      expect(enqueue).toHaveBeenCalledTimes(2); expect(listeners).toBe(0)
      expect(f.verify).toHaveBeenCalledTimes(2)
      expect(f.maintenance.getTask({ bookId: id(1), contentHash: 'b'.repeat(64) }, 'index')?.state).toBe('succeeded')
    }
  })

  it('入队同步边界释放容量时不会漏掉已发生的快照变化', async () => {
    const f = fixture(), waiting = gate()
    f.tasks.enqueue({ id: 'other', type: 'thumbnail', execute: () => waiting.promise })
    const original = f.maintenance.enqueue.bind(f.maintenance)
    const enqueue = vi.spyOn(f.maintenance, 'enqueue').mockImplementationOnce(() => {
      f.tasks.cancel('other')
      throw new TaskCoordinatorCapacityError()
    }).mockImplementation((...args) => original(...args))
    f.queue.start(); f.queue.notify(id(1)); await flush(f.queue)
    expect(enqueue).toHaveBeenCalledTimes(2); expect(f.verify).toHaveBeenCalledOnce()
  })

  it('溢出改用有界分页全扫，扫描已访问书籍的新提交仍会在本次运行重查', async () => {
    const count = MAX_PENDING_CHAPTER_RECHECKS + 2, f = fixture(count), seen: string[] = []
    let injected = false
    f.verify.mockImplementation(async (_root, _worker, facts) => {
      seen.push(facts.id)
      if (f.library.listIndexBookIds.mock.calls.length > 0 && facts.id === id(2) && !injected) {
        injected = true; f.queue.notify(id(1))
      }
      return {} as CacheFile
    })
    for (let n = 1; n <= count; n++) f.queue.notify(id(n))
    f.queue.start(); await flush(f.queue)
    expect(new Set(seen).size).toBe(count); expect(injected).toBe(true); expect(seen.at(-1)).toBe(id(1))
    expect(f.library.listIndexBookIds.mock.calls.every(([, limit]) => limit === MAX_PENDING_CHAPTER_RECHECKS)).toBe(true)
    expect(f.library.listIndexBookIds).toHaveBeenCalledTimes(3)
  })

  it('正常启动全扫分页检查全部书籍，启动前重复请求和重复start合并', async () => {
    const count = MAX_PENDING_CHAPTER_RECHECKS + 2, f = fixture(count)
    f.queue.requestScan(); f.queue.requestScan()
    expect(f.library.listIndexBookIds).not.toHaveBeenCalled()
    f.queue.start(); f.queue.start(); await flush(f.queue)
    expect(f.verify).toHaveBeenCalledTimes(count)
    expect(new Set(f.verify.mock.calls.map((call) => call[2].id)).size).toBe(count)
    expect(f.library.listIndexBookIds.mock.calls).toEqual([
      [null, MAX_PENDING_CHAPTER_RECHECKS], [id(MAX_PENDING_CHAPTER_RECHECKS), MAX_PENDING_CHAPTER_RECHECKS],
      [id(count), MAX_PENDING_CHAPTER_RECHECKS],
    ])
  })

  it('永久失败不会在任务进度/完成时热循环，其他书籍仍能完成且新通知允许重试', async () => {
    const f = fixture(2)
    f.verify.mockImplementation(async (_root, _worker, facts) => facts.id === id(1) ? null : {} as CacheFile)
    f.queue.start(); f.queue.notify(id(1)); f.queue.notify(id(2)); await flush(f.queue)
    expect(f.rebuild).toHaveBeenCalledOnce(); expect(f.verify).toHaveBeenCalledTimes(2)
    f.tasks.enqueue({ id: 'unrelated', type: 'thumbnail', execute: () => undefined })
    await vi.waitFor(() => expect(f.tasks.get('unrelated')?.state).toBe('succeeded'))
    expect(f.rebuild).toHaveBeenCalledOnce()
    f.queue.notify(id(1)); await flush(f.queue); expect(f.rebuild).toHaveBeenCalledTimes(2)
  })

  it('导入旧索引终止后只重试一次持久待办，等待该重试结束再做最终检查', async () => {
    const old = gate(), retried = gate()
    let f: ReturnType<typeof fixture>
    const retry = vi.fn(async () => {
      f.tasks.enqueue({ id: 'retry-index', type: 'index', execute: async () => { await retried.promise; throw new Error('persistent failure') } })
      f.importTasks.set(id(1), 'retry-index')
    })
    f = fixture(1, retry)
    f.tasks.enqueue({ id: 'old-index', type: 'index', execute: () => old.promise }); f.importTasks.set(id(1), 'old-index')
    f.queue.start(); f.queue.notify(id(1))
    await vi.waitFor(() => expect(f.tasks.get('old-index')?.state).toBe('running'))
    expect(retry).not.toHaveBeenCalled()
    old.resolve(); await vi.waitFor(() => expect(f.tasks.get('retry-index')?.state).toBe('running'))
    expect(f.verify).not.toHaveBeenCalled()
    retried.resolve(); await flush(f.queue)
    expect(retry).toHaveBeenCalledOnce(); expect(f.verify).toHaveBeenCalledOnce()
  })

  it('关闭解除容量等待，晚到提交和start不会安排任务', async () => {
    const f = fixture(), waiting = gate()
    for (let n = 0; n < MAX_RETAINED_TASK_SNAPSHOTS; n++) f.tasks.enqueue({ id: `busy-${n}`, type: 'thumbnail', execute: () => waiting.promise })
    f.queue.start(); f.queue.notify(id(1)); await Promise.resolve()
    f.queue.dispose(); f.queue.notify(id(1)); f.queue.start(); await flush(f.queue)
    waiting.resolve(); await f.tasks.beginShutdown()
    expect(f.verify).not.toHaveBeenCalled()
  })

  it('关闭取消计算，但关键提交由真实协调器等待，不能提前关闭事实库', async () => {
    const f = fixture(), waiting = gate()
    f.verify.mockResolvedValue(null)
    f.rebuild.mockImplementation(async (_job, context) => {
      expect(context.enterCommit()).toBe(true)
      await waiting.promise
      expect(context.signal.aborted).toBe(false)
      expect(context.reportProgress({ completedUnits: 6, totalUnits: 6 })).toBe(true)
      expect(context.enterFinalize()).toBe(true)
    })
    f.queue.start(); f.queue.notify(id(1))
    await vi.waitFor(() => expect(f.tasks.list()[0]?.phase).toBe('committing'))
    f.queue.dispose()
    let closed = false
    const shutdown = f.tasks.beginShutdown().then(() => { closed = true })
    await Promise.resolve(); expect(closed).toBe(false)
    waiting.resolve(); await shutdown; await flush(f.queue)
    expect(f.tasks.list()[0]?.state).toBe('succeeded'); expect(closed).toBe(true)
  })
})
