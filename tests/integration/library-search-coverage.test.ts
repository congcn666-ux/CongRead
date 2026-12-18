// @vitest-environment node
import * as files from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { build } from 'vite'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseConnection } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { BookImportService } from '../../src/main/services/book-import-service'
import { PostImportQueue } from '../../src/main/services/import/post-processing-queue'
import { createChapterSearchSourceReader } from '../../src/main/services/search/chapter-source-reader'
import { createIndexProcessor } from '../../src/main/services/search/index-processor'
import { SearchService } from '../../src/main/services/search/service'
import { TaskCoordinator } from '../../src/main/services/tasks/coordinator'

const workerDir = path.resolve('.vite/test-library-search-coverage')
const indexWorker = path.join(workerDir, 'search-worker.js')
const queryWorker = path.join(workerDir, 'query-worker.js')

beforeAll(async () => {
  for (const [entry, filename, emptyOutDir] of [
    ['search/worker-entry', 'search-worker.js', true],
    ['search/query-worker-entry', 'query-worker.js', false],
  ] as const) {
    await build({
      configFile: false,
      logLevel: 'silent',
      build: {
        ssr: path.resolve(`src/main/services/${entry}.ts`),
        outDir: workerDir,
        emptyOutDir,
        rollupOptions: { output: { format: 'cjs', entryFileNames: filename } },
      },
    })
  }
}, 30_000)

describe('F17-04 全书库搜索覆盖率与索引状态回报', () => {
  let root: string
  let userData: string
  let connection: DatabaseConnection
  const disposals: Array<() => Promise<void>> = []

  beforeEach(async () => {
    root = await files.mkdtemp(path.join(tmpdir(), 'congread-library-search-coverage-'))
    userData = path.join(root, 'data')
    await files.mkdir(userData, { recursive: true })
    connection = new DatabaseConnection(path.join(userData, 'facts.sqlite'), 1000, 'DELETE').open()
  })

  afterEach(async () => {
    for (const dispose of disposals.splice(0).reverse()) await dispose()
    connection.close()
    await files.rm(root, { recursive: true, force: true })
  })

  function insertEpub(id: string, title: string) {
    const now = new Date().toISOString()
    connection.database.prepare(
      `INSERT INTO books (id, format, title, author, imported_title, imported_author, content_hash, original_file_name, content_length, status, imported_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, 'epub', title, null, title, null, 'c'.repeat(64), `${title}.epub`, 42, 'unread', now)
  }

  it('区分空书库、全未索引、部分可用（含 0 命中）与索引完成，不把未索引误报为无结果', async () => {
    const context = createSqliteRepositoryContext(connection)
    const tasks = new TaskCoordinator({ capacity: 2 })
    // 故意暂不注册 index 处理器，先让导入的书籍停留在未索引/排队态
    const queue = new PostImportQueue(userData, context.library, tasks)
    const chapters = createChapterSearchSourceReader(
      context.chapters,
      id => context.annotations.searchMarks(id),
      id => context.tags.searchTags(id),
      id => context.annotations.searchBookmarks(id),
      id => context.books.readAuthor(id),
    )
    const service = new SearchService(userData, context.library, queryWorker, queue, { chapters })
    const importer = new BookImportService(userData, context.library, queue)
    disposals.push(async () => { service.dispose(); queue.dispose(); await tasks.beginShutdown() })

    // 1. 空书库：明确为 ready 且 total === 0
    const empty = await service.query({ schemaVersion: 1, scope: { kind: 'library' }, keyword: '晨雾' })
    expect(empty.state).toBe('ready')
    expect(empty.total).toBe(0)
    expect(empty.items).toEqual([])
    expect(empty.coverage).toEqual({ indexedBooks: 0, pendingBooks: 0, failedBooks: 0, unsupportedBooks: 0 })
    expect(empty.groups).toEqual({ byBook: [], byField: [], truncatedBooks: false })

    // 2. 导入两本 TXT 但未建索引：必须返回 unavailable 与 total: null，绝不返回 total: 0
    const file1 = path.join(root, '第一册.txt')
    const file2 = path.join(root, '第二册.txt')
    const file3 = path.join(root, '第三册.txt')
    await files.writeFile(file1, '晨雾笼罩山谷。\n', 'utf8')
    await files.writeFile(file2, '山谷尽头有灯塔。\n', 'utf8')
    await files.writeFile(file3, '石桥边流水潺潺。\n', 'utf8')
    const book1 = await importer.import(file1)
    const book2 = await importer.import(file2)
    const book3 = await importer.import(file3)

    const allPending = await service.query({ schemaVersion: 1, scope: { kind: 'library' }, keyword: '晨雾' })
    expect(allPending.state).toBe('unavailable')
    expect(allPending.total).toBeNull()
    expect(allPending.items).toEqual([])
    expect(allPending.groups).toBeUndefined()
    expect(allPending.coverage).toEqual({ indexedBooks: 0, pendingBooks: 3, failedBooks: 0, unsupportedBooks: 0 })

    // 3. 仅为 book1 构建索引，book2 保留未索引，book3 写入损坏缓存，并添加 1 本不支持格式的 EPUB
    const taskContext = {
      signal: new AbortController().signal,
      reportProgress: () => true,
      enterCommit: () => true,
      enterFinalize: () => true,
    }
    const processor = createIndexProcessor(userData, context.library, indexWorker, { chapters })
    await processor({ bookId: book1.id, contentHash: book1.contentHash }, taskContext)
    await files.writeFile(path.join(userData, 'search-cache', `${book3.id}.sqlite`), 'corrupted-not-sqlite', 'utf8')
    insertEpub('22222222-2222-4222-8222-222222222222', '电子册')

    // 3a. 已索引书命中：state === 'partial' 且四类覆盖率精确统计
    const partialHit = await service.query({ schemaVersion: 1, scope: { kind: 'library' }, keyword: '晨雾' })
    expect(partialHit.state).toBe('partial')
    expect(partialHit.total).toBe(1)
    expect(partialHit.items[0]).toMatchObject({ bookId: book1.id, field: 'body' })
    expect(partialHit.coverage).toEqual({ indexedBooks: 1, pendingBooks: 1, failedBooks: 1, unsupportedBooks: 1 })

    // 3b. 已索引书无命中但仍有未完成书籍：仍为 partial（而非 ready），提醒用户结果不完整
    const partialMiss = await service.query({ schemaVersion: 1, scope: { kind: 'library' }, keyword: '灯塔' })
    expect(partialMiss.state).toBe('partial')
    expect(partialMiss.total).toBe(0)
    expect(partialMiss.items).toEqual([])
    expect(partialMiss.coverage).toEqual({ indexedBooks: 1, pendingBooks: 1, failedBooks: 1, unsupportedBooks: 1 })

    // 4. 仅针对 book1 修改作者触发 facts-changed 过期：仅搜正文仍 ready，搜全部字段准确报 pendingBooks: 1
    context.books.setMetadata(book1.id, { title: '第一册', author: '晨雾作者', description: null })
    const bodyOnly = await service.query({
      schemaVersion: 1,
      scope: { kind: 'library' },
      keyword: '晨雾',
      filters: { bookIds: [book1.id], fields: ['body'] },
    })
    expect(bodyOnly.state).toBe('ready')
    expect(bodyOnly.total).toBe(1)
    expect(bodyOnly.coverage).toEqual({ indexedBooks: 1, pendingBooks: 0, failedBooks: 0, unsupportedBooks: 0 })

    const allFieldsStale = await service.query({
      schemaVersion: 1,
      scope: { kind: 'library' },
      keyword: '晨雾',
      filters: { bookIds: [book1.id] },
    })
    expect(allFieldsStale.state).toBe('unavailable')
    expect(allFieldsStale.total).toBeNull()
    expect(allFieldsStale.coverage).toEqual({ indexedBooks: 0, pendingBooks: 1, failedBooks: 0, unsupportedBooks: 0 })

    // 5. 补齐 book1/book2/book3 索引后筛选 txt：全部变为 ready，pending/failed 均为 0
    await files.rm(path.join(userData, 'search-cache', `${book3.id}.sqlite`), { force: true })
    for (const book of [book1, book2, book3]) {
      await processor({ bookId: book.id, contentHash: book.contentHash }, taskContext)
    }
    const allReady = await service.query({
      schemaVersion: 1,
      scope: { kind: 'library' },
      keyword: '灯塔',
      filters: { formats: ['txt'] },
    })
    expect(allReady.state).toBe('ready')
    expect(allReady.total).toBe(1)
    expect(allReady.items[0]).toMatchObject({ bookId: book2.id })
    expect(allReady.coverage).toEqual({ indexedBooks: 3, pendingBooks: 0, failedBooks: 0, unsupportedBooks: 0 })
  }, 30_000)

  it('旧过期缓存叠加失败索引任务时归入 failedBooks，且缓存根目录不可用时优雅返回 unavailable', async () => {
    const context = createSqliteRepositoryContext(connection)
    const tasks = new TaskCoordinator({ capacity: 1 })
    const queue = new PostImportQueue(userData, context.library, tasks)
    const chapters = createChapterSearchSourceReader(
      context.chapters,
      id => context.annotations.searchMarks(id),
      id => context.tags.searchTags(id),
      id => context.annotations.searchBookmarks(id),
      id => context.books.readAuthor(id),
    )
    const importer = new BookImportService(userData, context.library, queue)
    const file = path.join(root, '霜雪.txt')
    await files.writeFile(file, '霜雪落满松枝。\n', 'utf8')
    const book = await importer.import(file)

    // 先正常构建索引，再改作者让缓存 stale，再注入失败任务
    const processor = createIndexProcessor(userData, context.library, indexWorker, { chapters })
    await processor({ bookId: book.id, contentHash: book.contentHash }, {
      signal: new AbortController().signal,
      reportProgress: () => true,
      enterCommit: () => true,
      enterFinalize: () => true,
    })
    context.books.setMetadata(book.id, { title: '霜雪', author: '松下客', description: null })

    const now = new Date().toISOString()
    const failedTaskService = new SearchService(
      userData,
      context.library,
      queryWorker,
      {
        getTask: () => ({
          schemaVersion: 1,
          id: 'task-failed-1',
          type: 'index',
          state: 'failed',
          phase: 'finished',
          completedUnits: 0,
          totalUnits: 1,
          message: '索引失败',
          errorCode: 'WORKER_FAILED',
          canCancel: false,
          createdAt: now,
          updatedAt: now,
          startedAt: now,
          finishedAt: now,
        }),
      },
      { chapters },
    )
    disposals.push(async () => { failedTaskService.dispose(); queue.dispose(); await tasks.beginShutdown() })

    const staleWithFailedTask = await failedTaskService.query({
      schemaVersion: 1,
      scope: { kind: 'library' },
      keyword: '霜雪',
    })
    expect(staleWithFailedTask.state).toBe('unavailable')
    expect(staleWithFailedTask.total).toBeNull()
    expect(staleWithFailedTask.coverage).toEqual({ indexedBooks: 0, pendingBooks: 0, failedBooks: 1, unsupportedBooks: 0 })

    // 破坏 search-cache 根目录（改为普通文件）并增加 1 本 epub，验证优雅降级而不是崩溃
    await files.rm(path.join(userData, 'search-cache'), { recursive: true, force: true })
    await files.writeFile(path.join(userData, 'search-cache'), 'occupied', 'utf8')
    insertEpub('33333333-3333-4333-8333-333333333333', '电子册')

    const brokenRoot = await failedTaskService.query({
      schemaVersion: 1,
      scope: { kind: 'library' },
      keyword: '霜雪',
    })
    expect(brokenRoot.state).toBe('unavailable')
    expect(brokenRoot.total).toBeNull()
    expect(brokenRoot.coverage).toEqual({ indexedBooks: 0, pendingBooks: 0, failedBooks: 1, unsupportedBooks: 1 })
  }, 30_000)
})
