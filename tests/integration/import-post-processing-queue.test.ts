// @vitest-environment node
import * as files from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseConnection } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { BookImportService } from '../../src/main/services/book-import-service'
import { PostImportQueue } from '../../src/main/services/import/post-processing-queue'
import { POST_IMPORT_FILE, readPostImportWork } from '../../src/main/services/import/post-processing'
import { LibraryRepository } from '../../src/main/services/library-repository'
import { TaskCoordinator } from '../../src/main/services/tasks/coordinator'
import type { LibraryRepositoryContract } from '../../src/main/services/repository-contracts'

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, rename: vi.fn(actual.rename) }
})
const actualFiles = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
let root: string, userData: string, source: string, connection: DatabaseConnection | undefined
beforeEach(async () => {
  root = await files.mkdtemp(path.join(os.tmpdir(), 'congread-processing-queue-')); userData = path.join(root, 'data'); source = path.join(root, 'source.txt')
  await files.writeFile(source, '第一章\n正文\n第二章\n正文')
  vi.mocked(files.rename).mockReset().mockImplementation(actualFiles.rename)
})
afterEach(async () => { vi.restoreAllMocks(); connection?.close(); connection = undefined; await files.rm(root, { recursive: true, force: true }) })
function setup(kind: 'json' | 'sqlite', capacity = 1) {
  let library: LibraryRepositoryContract
  if (kind === 'json') library = new LibraryRepository(userData)
  else {
    connection = new DatabaseConnection(path.join(root, 'test.sqlite')).open()
    library = createSqliteRepositoryContext(connection).library
  }
  const coordinator = new TaskCoordinator({ capacity }), queue = new PostImportQueue(userData, library, coordinator)
  return { library, coordinator, queue, service: new BookImportService(userData, library, queue) }
}
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}
async function terminal(coordinator: TaskCoordinator, id: string, state: 'succeeded' | 'failed' | 'cancelled') {
  await vi.waitFor(() => expect(coordinator.get(id)?.state).toBe(state))
}

describe.each(['json', 'sqlite'] as const)('%s 后处理分发与独立确认', (kind) => {
  it('章节重查仅重试持久索引待办，不重排未完成或失败的分析', async () => {
    const { service, coordinator, queue } = setup(kind), book = await service.import(source)
    const analyse = vi.fn(async () => { throw new Error('analysis must not be retried') })
    const index = vi.fn(async () => undefined)
    queue.register('analyze', analyse); queue.register('index', index)
    try {
      const ids = await queue.dispatchIndex(book)
      expect(ids).toHaveLength(1)
      await terminal(coordinator, ids[0], 'succeeded')
      expect(analyse).not.toHaveBeenCalled(); expect(index).toHaveBeenCalledOnce()
      expect((await readPostImportWork(userData, book))?.pending).toEqual(['analyze'])
    } finally { queue.dispose(); await coordinator.beginShutdown() }
  })

  it('书架读取失败不阻断启动、不确认待办，存储恢复后可再次分发', async () => {
    const { service, library, coordinator, queue } = setup(kind), book = await service.import(source)
    const filename = path.join(userData, 'books', book.id, POST_IMPORT_FILE)
    const pending = await files.readFile(filename), processor = vi.fn(async () => undefined)
    queue.register('index', processor)
    if (kind === 'sqlite') vi.spyOn(library, 'listIndexBookIds').mockRejectedValueOnce(new Error('unavailable library'))
    else vi.spyOn(library, 'list').mockRejectedValueOnce(new Error('unavailable library'))
    await expect(queue.resume()).resolves.toBeUndefined()
    expect(processor).not.toHaveBeenCalled(); expect(coordinator.list()).toEqual([])
    expect(await files.readFile(filename)).toEqual(pending)
    await queue.resume()
    await vi.waitFor(() => expect(coordinator.list()[0]?.state).toBe('succeeded'))
    expect(processor).toHaveBeenCalledOnce()
    expect((await readPostImportWork(userData, book))?.pending).toEqual(['analyze'])
  })
  it('没有处理器就保留待办，不伪造任务或成功状态', async () => {
    const { service, coordinator, queue } = setup(kind), book = await service.import(source)
    expect(await queue.dispatch(book)).toEqual([]); await queue.resume()
    expect(coordinator.list()).toEqual([])
    expect((await readPostImportWork(userData, book))?.pending).toEqual(['analyze', 'index'])
  })
  it('实际处理器执行中仍可阅读，各自完成后独立确认；重开队列不重复已确认任务', async () => {
    const { service, coordinator, queue, library } = setup(kind, 2), analyze = deferred(), index = deferred()
    const analyzed: number[] = [], indexed: number[] = []
    queue.register('analyze', async (job, context) => {
      const content = await service.read(job.bookId); analyzed.push(content.text.split('\n').length)
      expect(Object.isFrozen(job)).toBe(true)
      context.reportProgress({ completedUnits: 1, totalUnits: 1 }); await analyze.promise
    })
    queue.register('index', async (job) => { indexed.push((await service.read(job.bookId)).text.indexOf('正文')); await index.promise })
    const book = await service.import(source)
    await vi.waitFor(() => { expect(analyzed).toEqual([4]); expect(indexed).toEqual([4]) })
    const snapshots = coordinator.list(), analyzeId = snapshots.find((task) => task.type === 'analyze')!.id, indexId = snapshots.find((task) => task.type === 'index')!.id
    expect(coordinator.getLatestAnalysisTask(book.id, book.contentHash)).toMatchObject({ id: analyzeId, state: 'running' })
    expect(coordinator.getLatestAnalysisTask(book.id, 'a'.repeat(64))).toBeNull()
    expect((await service.read(book.id)).text).toContain('第二章')
    expect((await readPostImportWork(userData, book))?.pending).toEqual(['analyze', 'index'])
    expect(await queue.dispatch(book)).toEqual([])
    analyze.resolve(); await terminal(coordinator, analyzeId, 'succeeded')
    expect(coordinator.getLatestAnalysisTask(book.id, book.contentHash)).toMatchObject({ id: analyzeId, state: 'succeeded' })
    expect((await readPostImportWork(userData, book))?.pending).toEqual(['index'])
    index.resolve(); await terminal(coordinator, indexId, 'succeeded')
    expect((await readPostImportWork(userData, book))?.pending).toEqual([])
    const restarted = new PostImportQueue(userData, library, new TaskCoordinator()), processor = vi.fn(async () => undefined)
    restarted.register('index', processor); await restarted.resume()
    expect(processor).not.toHaveBeenCalled()
    expect((await library.get(book.id)).progress.anchorOffset).toBe(0)
  })
  it('失败只保留该项待办，显式重试可恢复，不重新运行已成功项', async () => {
    const { service, coordinator, queue } = setup(kind)
    const analyze = vi.fn(async () => undefined), index = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new Error('worker failure')).mockResolvedValue(undefined)
    queue.register('analyze', analyze); queue.register('index', index)
    const book = await service.import(source)
    await vi.waitFor(() => expect(coordinator.list().find((task) => task.type === 'index')?.state).toBe('failed'))
    expect((await readPostImportWork(userData, book))?.pending).toEqual(['index'])
    expect((await service.read(book.id)).text).toContain('正文')
    const [retry] = await queue.dispatch(book); await terminal(coordinator, retry, 'succeeded')
    expect(analyze).toHaveBeenCalledOnce(); expect(index).toHaveBeenCalledTimes(2)
    expect((await readPostImportWork(userData, book))?.pending).toEqual([])
  })
  it('计算期取消不确认待办，下一次启动的队列重新分发', async () => {
    const { service, coordinator, queue, library } = setup(kind), entered = deferred(), release = deferred()
    queue.register('index', async () => { entered.resolve(); await release.promise })
    const book = await service.import(source); await entered.promise
    const id = coordinator.list()[0].id
    expect(coordinator.cancel(id)).toBe(true); release.resolve(); await terminal(coordinator, id, 'cancelled')
    expect((await readPostImportWork(userData, book))?.pending).toEqual(['analyze', 'index'])
    const nextCoordinator = new TaskCoordinator(), restarted = new PostImportQueue(userData, library, nextCoordinator)
    restarted.register('index', async (job) => { expect((await service.read(job.bookId)).text).toContain('正文') })
    await restarted.resume()
    await vi.waitFor(() => expect(nextCoordinator.list()[0]?.state).toBe('succeeded'))
    expect((await readPostImportWork(userData, book))?.pending).toEqual(['analyze'])
  })
  it('原子确认写入故障保持原待办，清理自己的暂存文件，重试成功', async () => {
    const { service, coordinator, queue } = setup(kind)
    queue.register('index', async () => undefined)
    vi.mocked(files.rename).mockImplementation(async (from, to) => {
      if (String(to).endsWith(POST_IMPORT_FILE)) throw new Error('acknowledgement write failed')
      return actualFiles.rename(from, to)
    })
    const book = await service.import(source)
    await vi.waitFor(() => expect(coordinator.list()[0]?.state).toBe('failed'))
    expect((await readPostImportWork(userData, book))?.pending).toEqual(['analyze', 'index'])
    expect((await files.readdir(path.join(userData, 'books', book.id))).some((name) => name.endsWith('.tmp'))).toBe(false)
    vi.mocked(files.rename).mockImplementation(actualFiles.rename)
    const [retry] = await queue.dispatch(book); await terminal(coordinator, retry, 'succeeded')
    expect((await readPostImportWork(userData, book))?.pending).toEqual(['analyze'])
  })
  it('退出拒绝新任务但不影响导入结果，后续队列可接管待办', async () => {
    const { service, coordinator, queue } = setup(kind)
    await coordinator.beginShutdown(); const processor = vi.fn(async () => undefined); queue.register('index', processor)
    const book = await service.import(source)
    expect(await queue.dispatch(book)).toEqual([]); expect(processor).not.toHaveBeenCalled()
    expect((await service.read(book.id)).text).toContain('正文')
    expect((await readPostImportWork(userData, book))?.pending).toEqual(['analyze', 'index'])
  })
})

it.runIf(process.platform === 'win32')('清单短暂被读取时，在同一任务内重新确认已提交的目录分析', async () => {
  const { service, coordinator, queue } = setup('sqlite')
  const book = await service.import(source)
  const processor = vi.fn(async () => undefined)
  queue.register('analyze', processor)
  let sharingError: string | undefined
  vi.mocked(files.rename).mockImplementationOnce(async (from, to) => {
    const reader = await actualFiles.open(to, 'r')
    try {
      await actualFiles.rename(from, to)
    } catch (error) {
      sharingError = (error as NodeJS.ErrnoException).code
      throw error
    } finally { await reader.close() }
  })
  try {
    const [id] = await queue.dispatch(book)
    await vi.waitFor(() => expect(coordinator.get(id)?.phase).toBe('finished'))
    expect(sharingError).toBe('EPERM')
    expect(coordinator.get(id)?.state).toBe('succeeded')
    expect(processor).toHaveBeenCalledOnce()
    expect((await readPostImportWork(userData, book))?.pending).toEqual(['index'])
  } finally { queue.dispose(); await coordinator.beginShutdown() }
})

it.each([false, true])('分发器故障（同步=%s）不能撤销已导入的书籍', async (synchronous) => {
  const { library } = setup('json'), queue = { dispatch: vi.fn(() => {
    if (synchronous) throw new Error('synchronous scheduling failure')
    return Promise.reject(new Error('asynchronous scheduling failure'))
  }) }
  const service = new BookImportService(userData, library, queue), book = await service.import(source)
  expect((await service.read(book.id)).text).toContain('正文')
  expect((await readPostImportWork(userData, book))?.pending).toEqual(['analyze', 'index'])
})

it('排队期间取消的任务不占用永久认领，显式重试仍可再次分发', async () => {
  const { service, coordinator, queue } = setup('json'), entered = deferred(), release = deferred()
  coordinator.enqueue({ id: 'occupy', type: 'backup', execute: async () => { entered.resolve(); await release.promise } })
  await entered.promise; queue.register('index', async () => undefined)
  const book = await service.import(source)
  await vi.waitFor(() => expect(coordinator.list().find((task) => task.type === 'index')?.state).toBe('queued'))
  const first = coordinator.list().find((task) => task.type === 'index')!.id
  expect(coordinator.cancel(first)).toBe(true)
  const [retry] = await queue.dispatch(book)
  expect(retry).not.toBe(first); release.resolve(); await terminal(coordinator, retry, 'succeeded')
})

it('正文版本或记录在处理期间改变/删除时，不确认旧任务', async () => {
  const { service, coordinator, queue, library } = setup('json'), entered = deferred(), release = deferred()
  queue.register('index', async () => { entered.resolve(); await release.promise })
  const book = await service.import(source); await entered.promise
  await library.remove(book.id); release.resolve()
  await vi.waitFor(() => expect(coordinator.list()[0]?.state).toBe('failed'))
  expect((await readPostImportWork(userData, book))?.pending).toEqual(['analyze', 'index'])
})

it('正式目录仍带导入归属凭据时不运行后台处理，避免与导入恢复争用', async () => {
  const { service, coordinator, queue } = setup('json'), book = await service.import(source)
  await files.writeFile(path.join(userData, 'books', book.id, 'import.owner.json'), 'not yet finalized')
  queue.register('index', async () => undefined)
  expect(await queue.dispatch(book)).toEqual([]); expect(coordinator.list()).toEqual([])
})

it('软删除取消计算和等待中的任务，恢复等待旧分析退出后再派发一次', async () => {
  const { service, queue, coordinator } = setup('sqlite')
  const book = await service.import(source)
  const books = createSqliteRepositoryContext(connection!).books
  const started = deferred(), release = deferred()
  const analyze = vi.fn(async () => undefined).mockImplementationOnce(async () => {
    started.resolve()
    await release.promise
  })
  queue.register('analyze', analyze)
  queue.register('index', async () => undefined)
  try {
    const [analysis, index] = await queue.dispatch(book)
    await started.promise
    await service.delete(book.id)
    queue.cancelForTrash(book.id)
    expect(coordinator.get(analysis!)?.state).toBe('cancelling')
    expect(coordinator.get(index!)?.state).toBe('cancelled')
    expect(await queue.dispatch(book)).toEqual([])
    await books.restoreDeleted(book.id)
    const resumed = queue.resumeAnalysis(book.id)
    release.resolve()
    await resumed
    await terminal(coordinator, analysis!, 'cancelled')
    await vi.waitFor(async () => expect((await readPostImportWork(userData, book))?.pending).toEqual(['index']))
    expect(analyze).toHaveBeenCalledTimes(2)
    expect(coordinator.list().some(task => task.state === 'failed')).toBe(false)
  } finally { release.resolve(); queue.dispose(); await coordinator.beginShutdown() }
})

it('不允许重复或未知处理器注册', () => {
  const { queue } = setup('json')
  queue.register('index', async () => undefined)
  expect(() => queue.register('index', async () => undefined)).toThrow()
})

it('确认暂存文件被篡改时拒绝发布，原始待办与正文保持不变', async () => {
  const { service, coordinator, queue, library } = setup('json'), get = library.get.bind(library)
  let changed = false
  vi.spyOn(library, 'get').mockImplementation(async (id) => {
    const directory = path.join(userData, 'books', id), names = await files.readdir(directory)
    const staging = names.find((name) => name.startsWith(`${POST_IMPORT_FILE}.`) && name.endsWith('.tmp'))
    if (staging && !changed) {
      changed = true
      await files.writeFile(path.join(directory, staging), '{"wrong":"replacement"}')
      await files.utimes(path.join(directory, staging), new Date(), new Date('2020-01-01T00:00:00Z'))
    }
    return get(id)
  })
  queue.register('index', async () => undefined)
  const book = await service.import(source)
  await vi.waitFor(() => expect(coordinator.list()[0]?.state).toBe('failed'))
  expect(changed).toBe(true)
  expect((await readPostImportWork(userData, book))?.pending).toEqual(['analyze', 'index'])
  expect((await service.read(book.id)).text).toContain('正文')
})

it('新导入碰到满额协调器时不丢待办，容量释放后本次运行自动续排', async () => {
  const { service, coordinator, queue } = setup('json'), release = deferred()
  const ids = Array.from({ length: 63 }, (_, index) => `occupy-${index}`)
  for (const id of ids) coordinator.enqueue({ id, type: 'backup', execute: () => release.promise })
  queue.register('index', async () => undefined)
  const book = await service.import(source)
  expect(await queue.dispatch(book)).toEqual([])
  expect((await readPostImportWork(userData, book))?.pending).toEqual(['analyze', 'index'])
  for (const id of ids.slice(1)) expect(coordinator.cancel(id)).toBe(true)
  await vi.waitFor(() => expect(coordinator.list().find((task) => task.type === 'index')?.id).toBeDefined())
  const retry = coordinator.list().find((task) => task.type === 'index')!.id
  release.resolve(); await terminal(coordinator, retry, 'succeeded')
  expect((await readPostImportWork(userData, book))?.pending).toEqual(['analyze'])
})

it('SQLite 启动待办按书籍 ID 有界分页，跨页处理且不读取整张书架', async () => {
  const { service, coordinator, queue, library } = setup('sqlite')
  const first = await service.import(source)
  await files.writeFile(source, '另一本书的独立内容')
  const second = await service.import(source)
  const realPage = library.listIndexBookIds.bind(library)
  const pages = vi.spyOn(library, 'listIndexBookIds').mockImplementation(async (afterId, limit) => {
    expect(limit).toBe(128)
    return (await realPage(afterId, limit)).slice(0, 1)
  })
  vi.spyOn(library, 'list').mockRejectedValue(new Error('不得全量读取书架'))
  const processed: string[] = []
  queue.register('index', async (job) => { processed.push(job.bookId) })
  await queue.resume()
  await vi.waitFor(() => expect(coordinator.list().filter((task) => task.state === 'succeeded')).toHaveLength(2))
  expect(pages).toHaveBeenCalledTimes(3)
  expect(pages.mock.calls.map(([afterId]) => afterId)).toEqual([null, ...[first.id, second.id].sort()])
  expect(processed.sort()).toEqual([first.id, second.id].sort())
  for (const book of [first, second]) expect((await readPostImportWork(userData, book))?.pending).toEqual(['analyze'])
})

it('SQLite 启动恢复遇到满额任务后等待本次容量恢复，不遗忘持久待办', async () => {
  const { service, coordinator, queue } = setup('sqlite'), release = deferred()
  const book = await service.import(source)
  for (let index = 0; index < 63; index++) coordinator.enqueue({ id: `occupy-${index}`, type: 'backup', execute: () => release.promise })
  const processor = vi.fn(async () => undefined)
  queue.register('index', processor)
  let finished = false
  const recovery = queue.resume().then(() => { finished = true })
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(finished).toBe(false)
  expect((await readPostImportWork(userData, book))?.pending).toEqual(['analyze', 'index'])
  for (let index = 1; index < 63; index++) expect(coordinator.cancel(`occupy-${index}`)).toBe(true)
  await recovery
  release.resolve()
  await vi.waitFor(() => expect(coordinator.list().find((task) => task.type === 'index')?.state).toBe('succeeded'))
  expect(processor).toHaveBeenCalledOnce()
  expect((await readPostImportWork(userData, book))?.pending).toEqual(['analyze'])
})

it('退出时中止满额待办扫描，不在存储关闭后重新排队', async () => {
  const { service, coordinator, queue } = setup('sqlite'), release = deferred()
  const book = await service.import(source)
  for (let index = 0; index < 63; index++) coordinator.enqueue({ id: `occupy-${index}`, type: 'backup', execute: () => release.promise })
  queue.register('index', async () => undefined)
  const recovery = queue.resume()
  await new Promise((resolve) => setTimeout(resolve, 20))
  queue.dispose()
  await expect(recovery).resolves.toBeUndefined()
  expect(await queue.dispatch(book)).toEqual([])
  expect((await readPostImportWork(userData, book))?.pending).toEqual(['analyze', 'index'])
  for (let index = 1; index < 63; index++) coordinator.cancel(`occupy-${index}`)
  release.resolve(); await coordinator.beginShutdown()
  expect(coordinator.list().some((task) => task.type === 'index')).toBe(false)
})

it('单书待办损坏不阻止其他书籍分发，也不阻止正文阅读', async () => {
  const { service, coordinator, queue } = setup('json'), first = await service.import(source)
  await files.writeFile(source, '另一份正文')
  const second = await service.import(source)
  await files.writeFile(path.join(userData, 'books', first.id, POST_IMPORT_FILE), '{invalid')
  const processed: string[] = []
  queue.register('index', async (job) => { processed.push(job.bookId) })
  await queue.resume()
  await vi.waitFor(() => expect(coordinator.list()[0]?.state).toBe('succeeded'))
  expect(processed).toEqual([second.id])
  expect((await service.read(first.id)).text).toContain('第二章')
})

it('处理器已进入收尾阶段时仍可独立确认，不重复进入阶段导致假失败', async () => {
  const { service, coordinator, queue } = setup('json')
  queue.register('index', async (_job, context) => { expect(context.enterFinalize()).toBe(true) })
  const book = await service.import(source)
  await vi.waitFor(() => expect(coordinator.list()[0]?.state).toBe('succeeded'))
  expect((await readPostImportWork(userData, book))?.pending).toEqual(['analyze'])
})

it('原子确认实际移动后报告故障时识别自己的已发布清单，不制造假失败', async () => {
  const { service, coordinator, queue } = setup('json')
  vi.mocked(files.rename).mockImplementation(async (from, to) => {
    await actualFiles.rename(from, to)
    if (String(to).endsWith(POST_IMPORT_FILE)) throw new Error('reported after effect')
  })
  queue.register('index', async () => undefined)
  const book = await service.import(source)
  await vi.waitFor(() => expect(coordinator.list()[0]?.state).toBe('succeeded'))
  expect((await readPostImportWork(userData, book))?.pending).toEqual(['analyze'])
})

it('并发任务同时成功时串行原子确认，不覆盖另一个任务的完成记录', async () => {
  const { service, coordinator, queue } = setup('json', 2), release = deferred()
  queue.register('analyze', () => release.promise); queue.register('index', () => release.promise)
  const book = await service.import(source)
  await vi.waitFor(() => expect(coordinator.list().filter((task) => task.state === 'running')).toHaveLength(2))
  release.resolve()
  await vi.waitFor(() => expect(coordinator.list().filter((task) => task.state === 'succeeded')).toHaveLength(2))
  expect((await readPostImportWork(userData, book))?.pending).toEqual([])
})

it('处理期间书籍目录被替换成 junction 时拒绝确认，不改写外部目录', async () => {
  const { service, coordinator, queue } = setup('json'), entered = deferred(), release = deferred()
  queue.register('index', async () => { entered.resolve(); await release.promise })
  const book = await service.import(source); await entered.promise
  const directory = path.join(userData, 'books', book.id), saved = path.join(root, 'saved'), outside = path.join(root, 'outside')
  await files.mkdir(outside); await files.writeFile(path.join(outside, 'keep.txt'), '外部资料')
  await files.rename(directory, saved); await files.symlink(outside, directory, 'junction')
  release.resolve(); await vi.waitFor(() => expect(coordinator.list()[0]?.state).toBe('failed'))
  expect(await files.readdir(outside)).toEqual(['keep.txt'])
  expect(await files.readFile(path.join(outside, 'keep.txt'), 'utf8')).toBe('外部资料')
  expect(JSON.parse(await files.readFile(path.join(saved, POST_IMPORT_FILE), 'utf8')).pending).toEqual(['analyze', 'index'])
})
