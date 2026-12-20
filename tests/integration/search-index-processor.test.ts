// @vitest-environment node
import { randomUUID } from 'node:crypto'
import * as files from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { build } from 'vite'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseConnection } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { BookImportService } from '../../src/main/services/book-import-service'
import { LibraryRepository } from '../../src/main/services/library-repository'
import { PostImportQueue } from '../../src/main/services/import/post-processing-queue'
import { readPostImportWork } from '../../src/main/services/import/post-processing'
import { TaskCoordinator } from '../../src/main/services/tasks/coordinator'
import { SearchCacheFiles } from '../../src/main/services/search/cache-files'
import { createIndexProcessor } from '../../src/main/services/search/index-processor'
import { createSpikeSample } from '../../src/main/services/search/fts-spike'
import iconv from 'iconv-lite'
import { MAX_BOOK_BYTES } from '../../src/shared/models'
import { SearchRepository } from '../../src/main/services/search/repository'
import type { LibraryRepositoryContract } from '../../src/main/services/repository-contracts'

const workerFile = path.resolve('.vite/test-search-worker/worker.cjs')
beforeAll(async () => {
  await build({ configFile: false, logLevel: 'silent', build: { ssr: path.resolve('src/main/services/search/worker-entry.ts'),
    outDir: path.dirname(workerFile), emptyOutDir: true, rollupOptions: { output: { format: 'cjs', entryFileNames: 'worker.cjs' } } } })
}, 30_000)
let root: string, userData: string, source: string, connection: DatabaseConnection | undefined
const coordinators: TaskCoordinator[] = []
beforeEach(async () => {
  root = await files.mkdtemp(path.join(tmpdir(), 'congread-real-index-'))
  userData = path.join(root, 'data'); source = path.join(root, 'source.txt')
  await files.writeFile(source, '第一章\n阅读星河🚀 CongRead\n第二章\n正文')
})
afterEach(async () => {
  for (const coordinator of coordinators.splice(0)) { coordinator.beginShutdown(); await coordinator.waitForShutdown() }
  connection?.close(); connection = undefined
  await files.rm(root, { recursive: true, force: true })
})
function coordinator() { const value = new TaskCoordinator(); coordinators.push(value); return value }
function setup(kind: 'json' | 'sqlite', worker = workerFile) {
  let library: LibraryRepositoryContract
  if (kind === 'json') library = new LibraryRepository(userData)
  else {
    connection = new DatabaseConnection(path.join(root, 'facts.sqlite')).open()
    library = createSqliteRepositoryContext(connection).library
  }
  const tasks = coordinator(), queue = new PostImportQueue(userData, library, tasks)
  queue.register('index', createIndexProcessor(userData, library, worker))
  return { library, tasks, queue, service: new BookImportService(userData, library, queue) }
}
async function terminal(tasks: TaskCoordinator, state: 'succeeded' | 'failed' | 'cancelled') {
  await vi.waitFor(() => expect(tasks.list().find((task) => task.type === 'index')?.state).toBe(state), { timeout: 30_000 })
}

describe.each(['json', 'sqlite'] as const)('%s 真实索引线程', (kind) => {
  it('导入先可读，线程完成后独立发布缓存并只确认 index 待办', async () => {
    const { library, tasks, service } = setup(kind), original = await files.readFile(source)
    const book = await service.import(source)
    expect((await service.read(book.id)).text).toContain('阅读星河')
    await terminal(tasks, 'succeeded')
    expect((await readPostImportWork(userData, book))?.pending).toEqual(['analyze'])
    expect(await files.readFile(source)).toEqual(original)
    expect(await library.get(book.id)).toEqual(book)
    const cache = await SearchCacheFiles.open(userData), published = await cache.inspectPublished(book.id)
    expect(published).not.toBeNull()
    const database = new DatabaseConnection(published!.filename, 1000, 'DELETE').open()
    try {
      expect(new SearchRepository(database).getStatus(book).state).toBe('ready')
      expect(database.database.prepare("SELECT count(*) AS n FROM search_fts WHERE search_fts MATCH '阅读星'").get()?.n).toBe(1)
      expect(database.database.prepare("SELECT body FROM search_chunks WHERE field='title'").get()?.body).toBe(book.title)
    } finally { database.close() }
    const snapshot = tasks.list().find((task) => task.type === 'index')!
    expect(snapshot.completedUnits).toBe(snapshot.totalUnits)
    expect(snapshot.completedUnits).toBeGreaterThan(0)
    expect(await files.readdir(cache.directory)).toEqual([`${book.id}.sqlite`])
  })

  it('线程缺失/失败不回滚可读书籍，持久待办可由新队列重试', async () => {
    const { library, tasks, service } = setup(kind, path.join(root, 'missing-worker.cjs'))
    const book = await service.import(source)
    await terminal(tasks, 'failed')
    expect((await service.read(book.id)).text).toContain('阅读星河')
    expect((await readPostImportWork(userData, book))?.pending).toEqual(['analyze', 'index'])
    const retried = coordinator(), queue = new PostImportQueue(userData, library, retried)
    queue.register('index', createIndexProcessor(userData, library, workerFile))
    await queue.resume(); await terminal(retried, 'succeeded')
    expect((await readPostImportWork(userData, book))?.pending).toEqual(['analyze'])
  })
})

describe('索引计算隔离与幂等', () => {
  it('GB18030 源文件转码后超过 20 MiB 仍可阅读和建立真实搜索缓存', async () => {
    const original = '界'.repeat(7 * 1024 * 1024), encoded = iconv.encode(original, 'gb18030')
    expect(encoded.length).toBeLessThan(MAX_BOOK_BYTES)
    expect(Buffer.byteLength(original, 'utf8')).toBeGreaterThan(MAX_BOOK_BYTES)
    await files.writeFile(source, encoded)
    const { library, tasks, service } = setup('sqlite')
    const book = await service.import(source)
    expect(book.sourceEncoding).toBe('gb18030')
    expect(book.contentLength).toBe(original.length)
    expect((await service.read(book.id)).text).toBe(original)
    await vi.waitFor(() => expect(tasks.list().find((task) => task.type === 'index')?.state).toBe('succeeded'),
      { timeout: 180_000, interval: 250 })
    const cache = await SearchCacheFiles.open(userData), published = (await cache.inspectPublished(book.id))!
    const database = new DatabaseConnection(published.filename, 1000, 'DELETE').open()
    try {
      expect(new SearchRepository(database).getStatus(book).state).toBe('ready')
      expect(database.database.prepare("SELECT count(*) AS n FROM search_fts WHERE search_fts MATCH '界界界'").get()?.n)
        .toBeGreaterThan(0)
    } finally { database.close() }
    expect(await files.readFile(source)).toEqual(encoded)
    expect(await library.get(book.id)).toEqual(book)
  }, 240_000)

  it('真实 FTS5 构建期间 Main 事件循环继续响应，计算期取消保留待办且可重试', async () => {
    await files.writeFile(source, createSpikeSample(2 * 1024 * 1024))
    const { library, tasks, service } = setup('json')
    let cancelled = false, ticks = 0
    const timer = setInterval(() => { ticks++ }, 5)
    const dispose = tasks.subscribe((snapshots) => {
      const running = snapshots.find((task) => task.type === 'index' && task.state === 'running' && task.completedUnits > 0)
      if (running && !cancelled) { cancelled = true; tasks.cancel(running.id) }
    })
    const book = await service.import(source)
    try { await terminal(tasks, 'cancelled') } finally { clearInterval(timer); dispose() }
    expect(ticks).toBeGreaterThan(5)
    expect((await readPostImportWork(userData, book))?.pending).toContain('index')
    expect(await (await SearchCacheFiles.open(userData)).inspectPublished(book.id)).toBeNull()
    expect((await service.read(book.id)).text.length).toBe(book.contentLength)
    const retried = coordinator(), queue = new PostImportQueue(userData, library, retried)
    queue.register('index', createIndexProcessor(userData, library, workerFile))
    await queue.resume(); await terminal(retried, 'succeeded')
  }, 60_000)

  it('已发布索引可幂等确认，不依赖再次启动线程；强制重建才替换快照', async () => {
    const { library, tasks, service } = setup('json'), book = await service.import(source)
    await terminal(tasks, 'succeeded')
    const cache = await SearchCacheFiles.open(userData), before = (await cache.inspectPublished(book.id))!
    const retryTasks = coordinator(), id = randomUUID()
    retryTasks.enqueue({ id, type: 'index', execute: (context) => createIndexProcessor(userData, library, 'missing-worker.cjs')
      ({ bookId: book.id, contentHash: book.contentHash }, context) })
    await terminal(retryTasks, 'succeeded')
    expect((await cache.inspectPublished(book.id))?.identity.ino).toBe(before.identity.ino)
    const forced = coordinator()
    forced.enqueue({ id: randomUUID(), type: 'index', execute: (context) => createIndexProcessor(userData, library, workerFile, { force: true })
      ({ bookId: book.id, contentHash: book.contentHash }, context) })
    await terminal(forced, 'succeeded')
    expect((await cache.inspectPublished(book.id))?.identity.ino).not.toBe(before.identity.ino)
  })

  it('内部副本被篡改而事实 hash 未变时拒绝发布，不静默索引错误文本', async () => {
    const library = new LibraryRepository(userData), service = new BookImportService(userData, library)
    const book = await service.import(source), filename = path.join(userData, 'books', book.id, 'content.txt')
    const original = await files.readFile(filename, 'utf8')
    await files.writeFile(filename, 'x'.repeat(book.contentLength))
    const tasks = coordinator(), queue = new PostImportQueue(userData, library, tasks)
    queue.register('index', createIndexProcessor(userData, library, workerFile))
    await queue.resume(); await terminal(tasks, 'failed')
    expect(await (await SearchCacheFiles.open(userData)).inspectPublished(book.id)).toBeNull()
    expect((await readPostImportWork(userData, book))?.pending).toContain('index')
    await files.writeFile(filename, original)
    const [id] = await queue.dispatch(book)
    await vi.waitFor(() => expect(tasks.get(id)?.state).toBe('succeeded'), { timeout: 30_000 })
  })
})
