// @vitest-environment node
import * as files from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { BroadcastChannel } from 'node:worker_threads'
import { build } from 'vite'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseConnection } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { LibraryRepository } from '../../src/main/services/library-repository'
import type { LibraryRepositoryContract } from '../../src/main/services/repository-contracts'
import { BookImportService } from '../../src/main/services/book-import-service'
import { PostImportQueue } from '../../src/main/services/import/post-processing-queue'
import { readPostImportWork } from '../../src/main/services/import/post-processing'
import { TaskCoordinator } from '../../src/main/services/tasks/coordinator'
import { createIndexProcessor } from '../../src/main/services/search/index-processor'
import { createRebuildIndexProcessor } from '../../src/main/services/search/rebuild-processor'
import { SearchCacheFiles } from '../../src/main/services/search/cache-files'
import { runSearchQueryWorker } from '../../src/main/services/search/query-worker-client'
import { SearchService } from '../../src/main/services/search/service'
import { isSearchIndexStatus, isSearchPage } from '../../src/shared/search'

const directory = path.resolve('.vite/test-search-service'), indexWorker = path.join(directory, 'index.cjs'), queryWorker = path.join(directory, 'query.cjs')
beforeAll(async () => {
  for (const [entry, filename, empty] of [['worker-entry', 'index.cjs', true], ['query-worker-entry', 'query.cjs', false]] as const) {
    await build({ configFile: false, logLevel: 'silent', build: { ssr: path.resolve(`src/main/services/search/${entry}.ts`),
      outDir: directory, emptyOutDir: empty, rollupOptions: { output: { format: 'cjs', entryFileNames: filename } } } })
  }
}, 30_000)
let root: string, userData: string, source: string, connection: DatabaseConnection | undefined
const coordinators: TaskCoordinator[] = [], services: SearchService[] = []
const releaseGates: (() => void)[] = []
beforeEach(async () => {
  root = await files.mkdtemp(path.join(tmpdir(), 'congread-search-service-')); userData = path.join(root, 'data'); source = path.join(root, 'source.txt')
  await files.writeFile(source, '第一章\n阅读星河🚀\n阅读星河\n第二章')
})
afterEach(async () => {
  for (const service of services.splice(0)) service.dispose()
  for (const release of releaseGates.splice(0)) release()
  for (const tasks of coordinators.splice(0)) { tasks.beginShutdown(); await tasks.waitForShutdown() }
  connection?.close(); connection = undefined
  await files.rm(root, { recursive: true, force: true })
})
function setup(kind: 'json' | 'sqlite', registered = true) {
  let library: LibraryRepositoryContract
  if (kind === 'json') library = new LibraryRepository(userData)
  else {
    connection = new DatabaseConnection(path.join(root, 'facts.sqlite')).open()
    library = createSqliteRepositoryContext(connection).library
  }
  const tasks = new TaskCoordinator(); coordinators.push(tasks)
  const queue = new PostImportQueue(userData, library, tasks)
  if (registered) queue.register('index', createIndexProcessor(userData, library, indexWorker))
  const search = new SearchService(userData, library, queryWorker, queue); services.push(search)
  return { library, tasks, queue, search, importService: new BookImportService(userData, library, queue) }
}
function query(bookId: string, extra: object = {}) { return { schemaVersion: 1, scope: { kind: 'book', bookId }, keyword: '阅读星', ...extra } }
async function terminal(tasks: TaskCoordinator, state = 'succeeded') {
  await vi.waitFor(() => expect(tasks.list().find((task) => task.type === 'index')?.state).toBe(state), { timeout: 20_000 })
}
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  releaseGates.push(resolve)
  return { resolve, promise }
}

describe.each(['json', 'sqlite'] as const)('%s 当前事实与真实线程搜索', (kind) => {
  it('无索引不是零命中，真实后台完成后可查、可重启，不修改事实或源文件', async () => {
    const { library, tasks, queue, search, importService } = setup(kind, false), original = await files.readFile(source)
    const book = await importService.import(source), before = await library.get(book.id)
    expect((await search.getStatus(book.id)).state).toBe('unindexed')
    expect(await search.query(query(book.id))).toMatchObject({ state: 'unavailable', total: null, coverage: { pendingBooks: 1 } })
    queue.register('index', createIndexProcessor(userData, library, indexWorker)); await queue.resume(); await terminal(tasks)
    const status = await search.getStatus(book.id), page = await search.query(query(book.id, { pageSize: 1 }))
    expect(isSearchIndexStatus(status)).toBe(true); expect(status.state).toBe('ready')
    expect(isSearchPage(page)).toBe(true); expect(page.total).toBe(2); expect(page.nextCursor).not.toBeNull()
    const restarted = new SearchService(userData, library, queryWorker); services.push(restarted)
    const text = (await importService.read(book.id)).text
    expect((await restarted.query(query(book.id, { pageSize: 1, cursor: page.nextCursor }))).items[0].matchOffset)
      .toBe(text.indexOf('阅读星', text.indexOf('阅读星') + 1))
    expect(await library.get(book.id)).toEqual(before); expect(await files.readFile(source)).toEqual(original)
    expect((await readPostImportWork(userData, book))?.pending).toEqual(['analyze'])
  })

  it('真实任务排队、计算和失败保持关联，取消不会伪装成已建索引', async () => {
    const { tasks, queue, search, importService } = setup(kind, false), occupy = deferred(), compute = deferred()
    tasks.enqueue({ id: 'occupy', type: 'backup', execute: () => occupy.promise })
    queue.register('index', async () => { await compute.promise; throw new Error('private failure') })
    const book = await importService.import(source), job = { bookId: book.id, contentHash: book.contentHash }
    const queued = await search.getStatus(book.id)
    expect(queued.state).toBe('queued'); expect(queued.taskId).toBe(queue.getTask(job, 'index')?.id)
    occupy.resolve()
    await vi.waitFor(() => expect(tasks.list().find((task) => task.type === 'index')?.state).toBe('running'))
    expect((await search.getStatus(book.id)).state).toBe('indexing')
    compute.resolve(); await terminal(tasks, 'failed')
    const failed = await search.getStatus(book.id)
    expect(failed).toMatchObject({ state: 'failed', taskId: null, errorCode: 'WORKER_FAILED' })
    expect(isSearchIndexStatus(failed)).toBe(true)
    expect(await search.query(query(book.id))).toMatchObject({ state: 'unavailable', total: null, coverage: { failedBooks: 1 } })
    expect((await importService.read(book.id)).text).toContain('阅读星河')
    expect(queue.getTask({ ...job, contentHash: 'b'.repeat(64) }, 'index')).toBeNull()
  })

  it('缓存目录故障不改写未知文件、不改事实，可读书籍仍存在', async () => {
    const { library, search, importService } = setup(kind, false), book = await importService.import(source)
    const filename = path.join(userData, 'search-cache'); await files.writeFile(filename, 'preserve')
    expect((await search.getStatus(book.id)).state).toBe('failed')
    expect(await search.query(query(book.id))).toMatchObject({ state: 'unavailable', coverage: { failedBooks: 1 } })
    expect(await files.readFile(filename, 'utf8')).toBe('preserve')
    expect((await library.get(book.id)).contentHash).toBe(book.contentHash)
    expect((await importService.read(book.id)).text).toContain('第一章')
  })
})

it('SQLite 摘要保留真实状态、标签和回收站字段，默认排除回收站，标签为 AND', async () => {
  const { library, tasks, search, importService } = setup('sqlite'), book = await importService.import(source)
  await terminal(tasks)
  const now = '2026-10-11T00:00:00.000Z', database = connection!.database
  for (const tag of ['tag-a', 'tag-b']) {
    database.prepare('INSERT INTO tags VALUES (?,?,?,?)').run(tag, tag, now, now)
    database.prepare('INSERT INTO book_tags VALUES (?,?,?)').run(book.id, tag, now)
  }
  database.prepare('UPDATE books SET status=?, deleted_at=? WHERE id=?').run('finished', now, book.id)
  const snapshot = await library.getSearchSnapshot(book.id)
  expect(snapshot.book).toMatchObject({ status: 'finished', deletedAt: now, tagIds: ['tag-a', 'tag-b'] })
  expect(JSON.stringify(snapshot)).not.toContain('originalPath')
  expect(await search.query(query(book.id))).toMatchObject({ state: 'ready', total: 0, coverage: { indexedBooks: 0 } })
  expect((await search.query(query(book.id, { filters: { includeDeleted: true, statuses: ['finished'], tagIds: ['tag-a', 'tag-b'] } }))).total).toBe(2)
  expect((await search.query(query(book.id, { filters: { includeDeleted: true, tagIds: ['tag-a', 'missing'] } }))).total).toBe(0)
  await expect(library.get(book.id)).rejects.toMatchObject({ code: 'BOOK_NOT_FOUND' })
})

it('不支持的格式有明确状态；正文 hash 过期不使用旧索引', async () => {
  const { library, tasks, search, importService } = setup('sqlite'), book = await importService.import(source)
  await terminal(tasks)
  connection!.database.prepare('UPDATE books SET content_hash=? WHERE id=?').run('c'.repeat(64), book.id)
  expect(await search.getStatus(book.id)).toMatchObject({ state: 'stale', staleReason: 'content-changed' })
  expect(await search.query(query(book.id))).toMatchObject({ state: 'unavailable', total: null, coverage: { pendingBooks: 1 } })
  const snapshot = await library.getSearchSnapshot(book.id)
  const unsupported = new SearchService(userData, { getSearchSnapshot: async () => ({ ...snapshot, book: { ...snapshot.book, format: 'pdf' } }) }, queryWorker)
  services.push(unsupported)
  expect(await unsupported.getStatus(book.id)).toMatchObject({ state: 'unsupported' })
  expect(await unsupported.query(query(book.id))).toMatchObject({ state: 'unavailable', coverage: { unsupportedBooks: 1 } })
})

it('已排队索引取消后保留待办，不把终态取消映射为失败或完成', async () => {
  const { tasks, queue, search, importService } = setup('json', false), occupy = deferred()
  tasks.enqueue({ id: 'occupy', type: 'backup', execute: () => occupy.promise })
  queue.register('index', async () => undefined)
  const book = await importService.import(source), job = { bookId: book.id, contentHash: book.contentHash }
  await vi.waitFor(() => expect(queue.getTask(job, 'index')?.state).toBe('queued'))
  const task = queue.getTask(job, 'index')!
  expect(task.state).toBe('queued'); expect(tasks.cancel(task.id)).toBe(true)
  expect(queue.getTask(job, 'index')?.state).toBe('cancelled')
  expect((await search.getStatus(book.id)).state).toBe('unindexed')
  expect((await readPostImportWork(userData, book))?.pending).toContain('index')
  occupy.resolve()
})

it('发布后确认失败不丢已完成缓存，状态报告失败但旧快照仍能查询', async () => {
  const { library, tasks, queue, search, importService } = setup('json', false)
  const processor = createIndexProcessor(userData, library, indexWorker)
  queue.register('index', async (job, context) => { await processor(job, context); throw new Error('after publication failure') })
  const book = await importService.import(source); await terminal(tasks, 'failed')
  expect((await search.getStatus(book.id)).state).toBe('failed')
  expect(await search.query(query(book.id))).toMatchObject({ state: 'ready', total: 2, coverage: { indexedBooks: 1, failedBooks: 0 } })
  expect((await readPostImportWork(userData, book))?.pending).toContain('index')
})

it('线程返回期间事实改变或书籍删除时拒绝旧结果，不交付已删除书籍的片段', async () => {
  const { library, tasks, importService } = setup('sqlite'), book = await importService.import(source)
  await terminal(tasks)
  const changed = new SearchService(userData, library, queryWorker, undefined, { queryRunner: async (...args) => {
    const result = await runSearchQueryWorker(...args)
    connection!.database.prepare('UPDATE books SET status=? WHERE id=?').run('finished', book.id)
    return result
  } }); services.push(changed)
  await expect(changed.query(query(book.id))).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
  const removed = new SearchService(userData, library, queryWorker, undefined, { queryRunner: async (...args) => {
    const result = await runSearchQueryWorker(...args); await library.remove(book.id); return result
  } }); services.push(removed)
  await expect(removed.query(query(book.id))).rejects.toMatchObject({ code: 'BOOK_NOT_FOUND' })
})

it('线程返回期间外部替换文件时拒绝混合快照，重试可读取新文件', async () => {
  const { library, tasks, search, importService } = setup('json'), book = await importService.import(source)
  await terminal(tasks)
  const rebuilding = new SearchService(userData, library, queryWorker, undefined, { queryRunner: async (...args) => {
    const result = await runSearchQueryWorker(...args), filename = args[1].filename
    const replacement = path.join(root, 'external.sqlite')
    await files.copyFile(filename, replacement); await files.rename(replacement, filename)
    return result
  } }); services.push(rebuilding)
  await expect(rebuilding.query(query(book.id))).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
  expect((await search.query(query(book.id))).total).toBe(2)
})

it.each(['query', 'status'] as const)('%s 的真实 SQLite 线程退出后才原子发布，等待期间同书新读者回退且其他书可查', async (mode) => {
  const { library, tasks, queue, search, importService } = setup('json')
  const book = await importService.import(source); await terminal(tasks)
  const another = path.join(root, 'another.txt')
  await files.writeFile(another, '另一本书也会阅读星河')
  const other = await importService.import(another)
  await vi.waitFor(() => expect(queue.getTask({ bookId: other.id, contentHash: other.contentHash }, 'index')?.state).toBe('succeeded'))
  const request = query(book.id, { pageSize: 1 }), first = await search.query(request)
  expect(first.nextCursor).not.toBeNull()
  const cache = await SearchCacheFiles.open(userData), previous = (await cache.inspectPublished(book.id))!
  const oldBytes = await files.readFile(previous.filename)
  const channel = new BroadcastChannel(previous.filename), ready = deferred()
  channel.onmessage = () => ready.resolve()
  const held = new SearchService(userData, library, path.resolve('tests/fixtures/search-held-reader.cjs'))
  services.push(held)
  const pending = mode === 'query' ? held.query(request) : held.getStatus(book.id)
  const settled = Promise.allSettled([pending])
  try {
    await Promise.race([ready.promise, settled.then(() => { throw new Error('读取线程在打开受控句柄前已退出') })])
    if (process.platform === 'win32') {
      const probe = path.join(root, 'rename-probe.sqlite')
      await files.copyFile(previous.filename, probe)
      await expect(files.rename(probe, previous.filename)).rejects.toMatchObject({ code: 'EPERM' })
    }
    const job = { bookId: book.id, contentHash: book.contentHash }, id = 'repair'
    const writer = new TaskCoordinator(); coordinators.push(writer)
    writer.enqueue({ id, type: 'index', execute: (context) => createRebuildIndexProcessor(userData, library, indexWorker)(job, context) })
    const observing = new SearchService(userData, library, queryWorker, { getTask: () => writer.get(id) })
    services.push(observing)
    const otherOwner = await SearchCacheFiles.open(process.platform === 'win32' ? userData.toUpperCase() : userData)
    await vi.waitFor(() => {
      const release = otherOwner.tryReadPublished(book.id)
      release?.(); expect(release).toBeNull()
    }, { timeout: 5000 })
    expect(writer.get(id)).toMatchObject({ state: 'running', phase: 'computing' })
    expect((await files.readFile(previous.filename)).equals(oldBytes)).toBe(true)
    expect(await observing.getStatus(book.id)).toMatchObject({ state: 'indexing', taskId: id })
    expect(await observing.query(request)).toMatchObject({ state: 'unavailable', total: null, coverage: { pendingBooks: 1, failedBooks: 0 } })
    await expect(observing.query({ ...request, cursor: first.nextCursor })).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    expect((await search.query(query(other.id))).total).toBe(1)
    channel.postMessage('release')
    expect((await settled)[0]).toMatchObject({ status: 'fulfilled', value: { state: 'ready' } })
    await terminal(writer)
    expect((await cache.inspectPublished(book.id))?.identity.ino).not.toBe(previous.identity.ino)
    const backups = (await files.readdir(cache.directory)).filter((name) => name.endsWith('.retained'))
    expect(backups).toHaveLength(1)
    expect((await files.readFile(path.join(cache.directory, backups[0]!, 'index.sqlite'))).equals(oldBytes)).toBe(true)
    expect((await search.query(request)).total).toBe(2)
  } finally { channel.postMessage('release'); held.dispose(); channel.close(); await settled }
}, 20_000)

it('并发有上限，关闭会取消进行中的查询并拒绝后续访问', async () => {
  const { library, tasks, importService } = setup('json'), book = await importService.import(source)
  await terminal(tasks)
  const release = deferred(), entered: number[] = []
  const search = new SearchService(userData, library, queryWorker, undefined, { queryRunner: async (...args) => {
    entered.push(1); await release.promise; return runSearchQueryWorker(...args)
  } }); services.push(search)
  const first = search.query(query(book.id)), second = search.query(query(book.id))
  const results = Promise.allSettled([first, second])
  await vi.waitFor(() => expect(entered).toHaveLength(2))
  await expect(search.query(query(book.id))).rejects.toMatchObject({ code: 'STORAGE_FAILED', message: '搜索正在进行，请稍后重试。' })
  search.dispose(); release.resolve()
  for (const result of await results) expect(result).toMatchObject({ status: 'rejected', reason: { code: 'CANCELLED' } })
  await expect(search.getStatus(book.id)).rejects.toMatchObject({ code: 'CANCELLED' })
})

it('单次signal取消等待真实查询线程退出，其他查询及后续容量仍可用，不改事实或缓存', async () => {
  const { library, tasks, importService } = setup('sqlite'), book = await importService.import(source)
  await terminal(tasks)
  const before = await library.get(book.id), sourceBytes = await files.readFile(source)
  const canonical = path.join(userData, 'books', book.id, 'content.txt'), bodyBytes = await files.readFile(canonical)
  const { SearchCacheFiles } = await import('../../src/main/services/search/cache-files')
  const cache = await SearchCacheFiles.open(userData), file = await cache.inspectPublished(book.id)
  expect(file).not.toBeNull()
  const cacheBytes = await files.readFile(file!.filename)
  const started = deferred(); let exited = false, first = true
  const search = new SearchService(userData, library, queryWorker, undefined, { queryRunner: async (...args) => {
    if (!first) return runSearchQueryWorker(...args)
    first = false
    const pending = runSearchQueryWorker(...args)
    started.resolve()
    try { return await pending } finally { exited = true }
  } }); services.push(search)
  const controller = new AbortController()
  const cancelled = search.query(query(book.id), { signal: controller.signal })
  const rejected = expect(cancelled).rejects.toMatchObject({ code: 'CANCELLED' })
  await started.promise; controller.abort()
  const other = search.query(query(book.id))
  await rejected
  expect(exited).toBe(true)
  expect((await other).total).toBe(2)
  expect((await search.query(query(book.id))).total).toBe(2)
  expect(await library.get(book.id)).toEqual(before)
  expect((await files.readFile(source)).equals(sourceBytes)).toBe(true)
  expect((await files.readFile(canonical)).equals(bodyBytes)).toBe(true)
  expect((await files.readFile(file!.filename)).equals(cacheBytes)).toBe(true)
})

it.each(['cancel', 'dispose'] as const)('%s 后等待注入的查询执行器完成清理，才允许普通发布进入提交门', async (action) => {
  const { library, tasks, search, importService } = setup('json'), book = await importService.import(source)
  await terminal(tasks)
  const cache = await SearchCacheFiles.open(userData), previous = (await cache.inspectPublished(book.id))!
  const replacement = await cache.create(book.id, book.contentHash)
  await replacement.seedFrom(previous)
  const workerExited = deferred(), release = deferred(), controller = new AbortController()
  let runnerSettled = false
  const reader = new SearchService(userData, library, queryWorker, undefined, { queryRunner: async (...args) => {
    await runSearchQueryWorker(...args)
    workerExited.resolve(); await release.promise
    runnerSettled = true
    throw new Error('late runner failure')
  } }); services.push(reader)
  const cancelled = expect(reader.query(query(book.id), { signal: controller.signal })).rejects.toMatchObject({ code: 'CANCELLED' })
  await workerExited.promise
  const commit = vi.fn(() => runnerSettled), publishing = replacement.publish(commit, previous)
  try {
    await vi.waitFor(() => {
      const lease = cache.tryReadPublished(book.id)
      lease?.(); expect(lease).toBeNull()
    })
    if (action === 'cancel') controller.abort()
    else reader.dispose()
    expect(cache.tryReadPublished(book.id)).toBeNull()
    expect(commit).not.toHaveBeenCalled()
    expect((await cache.inspectPublished(book.id))?.identity.ino).toBe(previous.identity.ino)
    release.resolve(); await cancelled; await publishing
    expect(commit).toHaveBeenCalledOnce()
    expect((await search.getStatus(book.id)).state).toBe('ready')
  } finally {
    release.resolve(); reader.dispose()
    await Promise.allSettled([cancelled, publishing]); await replacement.cleanup()
  }
})

it('服务快捷空页也绑定当前正文，独立复核注入线程返回的快照和正文身份', async () => {
  const { library, tasks, search, importService } = setup('sqlite'), book = await importService.import(source)
  await terminal(tasks)
  const request = query(book.id, { navigation: true, pageSize: 1 })
  const excluded = await search.query({ ...request, filters: { formats: ['pdf'] } })
  expect(excluded).toMatchObject({ state: 'ready', total: 0, coverage: { indexedBooks: 0 },
    navigation: { startIndex: 0, previousCursor: null, lastCursor: null, contentHash: book.contentHash } })
  const first = await search.query(request)
  expect((await search.query({ ...request, cursor: first.nextCursor })).navigation).toMatchObject({
    startIndex: 1, snapshotId: first.navigation!.snapshotId, contentHash: book.contentHash })
  for (const key of ['contentHash', 'snapshotId'] as const) {
    const broken = new SearchService(userData, library, queryWorker, undefined, { queryRunner: async (...args) => {
      const result = await runSearchQueryWorker(...args)
      return { ...result, page: { ...result.page, navigation: { ...result.page.navigation!, [key]: 'f'.repeat(64) } } }
    } }); services.push(broken)
    const failed = await broken.query(request)
    expect(failed).toMatchObject({ state: 'unavailable', total: null, items: [], coverage: { failedBooks: 1 } })
    expect(failed).not.toHaveProperty('navigation')
  }
})

it('线程不可用或定位超过当前正文边界时明确失败，恢复查询后清除失败状态', async () => {
  const { library, tasks, importService } = setup('json'), book = await importService.import(source)
  await terminal(tasks)
  const unavailable = new SearchService(userData, library, path.join(root, 'missing.cjs')); services.push(unavailable)
  expect(await unavailable.query(query(book.id))).toMatchObject({ state: 'unavailable', coverage: { failedBooks: 1 } })
  expect((await unavailable.getStatus(book.id)).state).toBe('failed')
  let broken = true
  const search = new SearchService(userData, library, queryWorker, undefined, { queryRunner: async (...args) => {
    const result = await runSearchQueryWorker(...args)
    if (broken) return { ...result, page: { ...result.page, items: result.page.items.map((item) =>
      ({ ...item, locator: { schemaVersion: 1, format: 'txt', offset: book.contentLength + 1 } })) } }
    return result
  } }); services.push(search)
  expect(await search.query(query(book.id))).toMatchObject({ state: 'unavailable', coverage: { failedBooks: 1 } })
  expect((await search.getStatus(book.id)).state).toBe('failed')
  broken = false
  expect((await search.query(query(book.id))).total).toBe(2)
  expect((await search.getStatus(book.id)).state).toBe('ready')
})
