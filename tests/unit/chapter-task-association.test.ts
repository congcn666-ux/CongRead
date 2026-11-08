import { describe, expect, it } from 'vitest'
import { MAX_RETAINED_TASK_SNAPSHOTS, TaskCoordinator, TaskCoordinatorInputError } from '../../src/main/services/tasks/coordinator'

const association = { bookId: 'book-1', contentHash: 'a'.repeat(64) }
const flush = async () => { for (let index = 0; index < 20; index++) await Promise.resolve() }

describe('有界章节任务关联', () => {
  it('只按当前书籍及正文摘要匹配 analyze，复制关联且不向任务快照泄漏书籍事实', async () => {
    const tasks = new TaskCoordinator()
    const input = { ...association }
    tasks.enqueue({ id: 'matching', type: 'analyze', analysisBook: input, execute: () => undefined })
    input.bookId = 'mutated'; input.contentHash = 'b'.repeat(64)
    tasks.enqueue({ id: 'unassociated', type: 'analyze', execute: () => undefined })
    tasks.enqueue({ id: 'other-book', type: 'analyze', analysisBook: { ...association, bookId: 'book-2' }, execute: () => undefined })
    tasks.enqueue({ id: 'old-content', type: 'analyze', analysisBook: { ...association, contentHash: 'c'.repeat(64) }, execute: () => undefined })
    expect(tasks.getLatestAnalysisTask(association.bookId, association.contentHash)).toMatchObject({ id: 'matching', state: 'queued' })
    expect(tasks.getLatestAnalysisTask('missing', association.contentHash)).toBeNull()
    await flush()
    const result = tasks.getLatestAnalysisTask(association.bookId, association.contentHash)!
    expect(result).toMatchObject({ id: 'matching', state: 'succeeded' })
    expect(Object.isFrozen(result)).toBe(true)
    expect(JSON.stringify(tasks.list())).not.toMatch(/analysisBook|contentHash|bookId/)
    await tasks.beginShutdown()
  })

  it('最新提交的同书同正文任务优先，不被迟到完成的旧任务覆盖', async () => {
    const tasks = new TaskCoordinator({ capacity: 2 })
    let release!: () => void
    tasks.enqueue({ id: 'old', type: 'analyze', analysisBook: association,
      execute: () => new Promise<void>((resolve) => { release = resolve }) })
    await flush()
    expect(tasks.getLatestAnalysisTask(association.bookId, association.contentHash)?.state).toBe('running')
    tasks.enqueue({ id: 'new', type: 'analyze', analysisBook: association, execute: () => { throw new Error('fixture') } })
    await flush()
    expect(tasks.getLatestAnalysisTask(association.bookId, association.contentHash)).toMatchObject({ id: 'new', state: 'failed' })
    release(); await flush()
    expect(tasks.get('old')?.state).toBe('succeeded')
    expect(tasks.getLatestAnalysisTask(association.bookId, association.contentHash)).toMatchObject({ id: 'new', state: 'failed' })
    await tasks.beginShutdown()
  })

  it('关联随排队取消状态更新，快照回收后无残留关联历史', async () => {
    const tasks = new TaskCoordinator()
    tasks.enqueue({ id: 'cancelled', type: 'analyze', analysisBook: association, execute: () => undefined })
    expect(tasks.cancel('cancelled')).toBe(true)
    expect(tasks.getLatestAnalysisTask(association.bookId, association.contentHash)?.state).toBe('cancelled')
    for (let index = 0; index < MAX_RETAINED_TASK_SNAPSHOTS; index++) {
      tasks.enqueue({ id: `fill-${index}`, type: 'backup', execute: () => undefined })
      await flush()
    }
    expect(tasks.list()).toHaveLength(MAX_RETAINED_TASK_SNAPSHOTS)
    expect(tasks.get('cancelled')).toBeNull()
    expect(tasks.getLatestAnalysisTask(association.bookId, association.contentHash)).toBeNull()
    await tasks.beginShutdown()
  })

  it.each([null, [], { ...association, path: 'private' }, { ...association, bookId: '../private' },
    { ...association, bookId: 'x'.repeat(129) }, { ...association, contentHash: 'invalid' },
    Object.create(association), Object.defineProperty({}, 'bookId', { get() { throw new Error('private') } }),
  ])('非法分析关联原子拒绝，不改变任务窗口 %j', (analysisBook) => {
    const tasks = new TaskCoordinator()
    expect(() => tasks.enqueue({ id: 'invalid', type: 'analyze', analysisBook, execute: () => undefined } as never))
      .toThrow(TaskCoordinatorInputError)
    expect(tasks.list()).toEqual([])
  })

  it('索引或其他任务禁止借用章节关联', () => {
    const tasks = new TaskCoordinator()
    expect(() => tasks.enqueue({ id: 'invalid', type: 'index', analysisBook: association, execute: () => undefined }))
      .toThrow(TaskCoordinatorInputError)
    expect(tasks.list()).toEqual([])
  })
})
