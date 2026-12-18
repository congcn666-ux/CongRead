// @vitest-environment node
import * as files from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { build } from 'vite'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseConnection } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { BookImportService } from '../../src/main/services/book-import-service'
import { createChapterProcessor } from '../../src/main/services/chapters/processor'
import { PostImportQueue } from '../../src/main/services/import/post-processing-queue'
import { createChapterSearchSourceReader } from '../../src/main/services/search/chapter-source-reader'
import { createIndexProcessor } from '../../src/main/services/search/index-processor'
import { createSearchRuntime } from '../../src/main/services/search/runtime'
import { TaskCoordinator } from '../../src/main/services/tasks/coordinator'

const workerDir = path.resolve('.vite/test-library-search-filters')
const indexWorker = path.join(workerDir, 'search-worker.js')
const chapterWorker = path.join(workerDir, 'chapter-worker.js')

beforeAll(async () => {
  for (const [entry, filename, emptyOutDir] of [
    ['search/worker-entry', 'search-worker.js', true],
    ['search/query-worker-entry', 'query-worker.js', false],
    ['chapters/worker-entry', 'chapter-worker.js', false],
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

describe('F17-02 按类型、书籍和格式筛选并默认排除回收站书籍', () => {
  let root: string
  let userData: string
  let connection: DatabaseConnection
  const disposals: Array<() => Promise<void>> = []

  beforeEach(async () => {
    root = await files.mkdtemp(path.join(tmpdir(), 'congread-library-search-filters-'))
    userData = path.join(root, 'data')
    await files.mkdir(userData, { recursive: true })
    connection = new DatabaseConnection(path.join(userData, 'facts.sqlite'), 1000, 'DELETE').open()
  })

  afterEach(async () => {
    for (const dispose of disposals.splice(0).reverse()) await dispose()
    connection.close()
    await files.rm(root, { recursive: true, force: true })
  })

  async function setupRuntime() {
    const context = createSqliteRepositoryContext(connection)
    const tasks = new TaskCoordinator({ capacity: 3 })
    const queue = new PostImportQueue(userData, context.library, tasks)
    const chapters = createChapterSearchSourceReader(
      context.chapters,
      id => context.annotations.searchMarks(id),
      id => context.tags.searchTags(id),
      id => context.annotations.searchBookmarks(id),
      id => context.books.readAuthor(id),
    )
    let onCommitted: (bookId: string) => void = () => undefined
    queue.register('index', createIndexProcessor(userData, context.library, indexWorker, { chapters }))
    queue.register('analyze', createChapterProcessor(userData, context.chapters, chapterWorker, {
      onCommitted: id => onCommitted(id),
    }))
    const runtime = createSearchRuntime(userData, context.library, workerDir, tasks, queue, {
      chapters,
      retryPendingIndex: async id => { await queue.dispatchIndex(await context.library.get(id)) },
    })
    onCommitted = runtime.chaptersCommitted
    runtime.start()
    const importer = new BookImportService(userData, context.library, queue)
    disposals.push(async () => { queue.dispose(); runtime.dispose(); await tasks.beginShutdown() })

    const waitReady = async (bookIds: readonly string[]) => {
      await vi.waitFor(async () => {
        expect(tasks.list().filter(t => t.finishedAt === null)).toEqual([])
        for (const id of bookIds) {
          expect((await runtime.service.getStatus(id)).state).toBe('ready')
        }
      }, { timeout: 15_000 })
      expect(tasks.list().filter(t => t.state === 'failed')).toEqual([])
    }
    return { context, runtime, importer, waitReady }
  }

  it('按字段类型、书籍列表、格式、标签与阅读状态筛选，变更筛选后旧游标失效', async () => {
    const { context, runtime, importer, waitReady } = await setupRuntime()

    const fileA = path.join(root, '青岚风物.txt')
    const fileB = path.join(root, '白鹿札记.txt')
    const textA = '第一章 青岚初见\n\n青岚城外风声骤起，青岚桥上行人稀少。\n'
    const textB = '第一章 幽谷寻迹\n\n青岚山脉蜿蜒千里，山间雾气弥漫。\n'
    await files.writeFile(fileA, textA, 'utf8')
    await files.writeFile(fileB, textB, 'utf8')

    const bookA = await importer.import(fileA)
    const bookB = await importer.import(fileB)
    await waitReady([bookA.id, bookB.id])

    context.books.setMetadata(bookB.id, { title: '白鹿札记', author: '青岚散人', description: null })
    const tag = context.tags.create('山河录')
    context.tags.setForBook(bookB.id, [tag.id])
    context.books.setStatus(bookB.id, 'reading')
    const noteStart = textB.indexOf('蜿蜒千里')
    await context.annotations.create(userData, {
      bookId: bookB.id,
      contentHash: bookB.contentHash,
      kind: 'note',
      start: { schemaVersion: 1, format: 'txt', offset: noteStart },
      end: { schemaVersion: 1, format: 'txt', offset: noteStart + 4 },
      quote: '蜿蜒千里',
      note: '青岚山笔记批注',
    }, () => undefined)

    runtime.chaptersCommitted(bookB.id)
    await waitReady([bookA.id, bookB.id])

    // 1. 按类型筛选：仅搜作者与笔记
    const byFields = await runtime.service.query({
      schemaVersion: 1,
      scope: { kind: 'library' },
      keyword: '青岚',
      filters: { fields: ['author', 'note'] },
    })
    expect(byFields.state).toBe('ready')
    expect(byFields.items.every(item => item.field === 'author' || item.field === 'note')).toBe(true)
    expect(new Set(byFields.items.map(item => item.field))).toEqual(new Set(['author', 'note']))
    expect(byFields.items.every(item => item.bookId === bookB.id)).toBe(true)

    // 2. 按书籍筛选：仅限 bookA、空数组等于全库、不存在或非法 ID 安全返回空结果
    const onlyBookA = await runtime.service.query({
      schemaVersion: 1,
      scope: { kind: 'library' },
      keyword: '青岚',
      filters: { bookIds: [bookA.id] },
    })
    expect(onlyBookA.state).toBe('ready')
    expect(onlyBookA.coverage).toEqual({ indexedBooks: 1, pendingBooks: 0, failedBooks: 0, unsupportedBooks: 0 })
    expect(onlyBookA.items.length).toBeGreaterThan(0)
    expect(onlyBookA.items.every(item => item.bookId === bookA.id)).toBe(true)

    const emptyBookIds = await runtime.service.query({
      schemaVersion: 1,
      scope: { kind: 'library' },
      keyword: '青岚',
      filters: { bookIds: [] },
    })
    expect(emptyBookIds.coverage.indexedBooks).toBe(2)

    const missingBook = await runtime.service.query({
      schemaVersion: 1,
      scope: { kind: 'library' },
      keyword: '青岚',
      filters: { bookIds: ['00000000-0000-4000-8000-000000000099', 'not-a-uuid'] },
    })
    expect(missingBook.state).toBe('ready')
    expect(missingBook.total).toBe(0)
    expect(missingBook.items).toEqual([])
    expect(missingBook.coverage).toEqual({ indexedBooks: 0, pendingBooks: 0, failedBooks: 0, unsupportedBooks: 0 })

    // 3. 按格式筛选：引入一本 epub 事实记录，验证按 txt 排除 epub、按 epub 仅计入 epub 且不误报 txt 命中
    const epubId = '11111111-1111-4111-8111-111111111111'
    const now = new Date().toISOString()
    connection.database.prepare(
      `INSERT INTO books (id, format, title, author, imported_title, imported_author, content_hash, original_file_name, content_length, status, imported_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(epubId, 'epub', '青岚电子书', null, '青岚电子书', null, 'a'.repeat(64), '青岚电子书.epub', 50, 'unread', now)

    const onlyTxt = await runtime.service.query({
      schemaVersion: 1,
      scope: { kind: 'library' },
      keyword: '青岚',
      filters: { formats: ['txt'] },
    })
    expect(onlyTxt.state).toBe('ready')
    expect(onlyTxt.coverage).toEqual({ indexedBooks: 2, pendingBooks: 0, failedBooks: 0, unsupportedBooks: 0 })

    const onlyEpub = await runtime.service.query({
      schemaVersion: 1,
      scope: { kind: 'library' },
      keyword: '青岚',
      filters: { formats: ['epub'] },
    })
    expect(onlyEpub.state).toBe('unavailable')
    expect(onlyEpub.coverage).toEqual({ indexedBooks: 0, pendingBooks: 0, failedBooks: 0, unsupportedBooks: 1 })

    const onlyPdf = await runtime.service.query({
      schemaVersion: 1,
      scope: { kind: 'library' },
      keyword: '青岚',
      filters: { formats: ['pdf'] },
    })
    expect(onlyPdf.state).toBe('ready')
    expect(onlyPdf.total).toBe(0)
    expect(onlyPdf.coverage).toEqual({ indexedBooks: 0, pendingBooks: 0, failedBooks: 0, unsupportedBooks: 0 })

    // 4. 按阅读状态和标签组合筛选
    const byStatusAndTag = await runtime.service.query({
      schemaVersion: 1,
      scope: { kind: 'library' },
      keyword: '青岚',
      filters: { formats: ['txt'], statuses: ['reading'], tagIds: [tag.id] },
    })
    expect(byStatusAndTag.state).toBe('ready')
    expect(byStatusAndTag.coverage.indexedBooks).toBe(1)
    expect(byStatusAndTag.items.every(item => item.bookId === bookB.id)).toBe(true)

    // 5. 变更 bookIds 筛选后复用旧分页游标必须被拒绝
    const firstPage = await runtime.service.query({
      schemaVersion: 1,
      scope: { kind: 'library' },
      keyword: '青岚',
      pageSize: 1,
      filters: { formats: ['txt'], bookIds: [bookA.id, bookB.id] },
    })
    expect(firstPage.nextCursor).not.toBeNull()
    await expect(runtime.service.query({
      schemaVersion: 1,
      scope: { kind: 'library' },
      keyword: '青岚',
      pageSize: 1,
      cursor: firstPage.nextCursor,
      filters: { formats: ['txt'], bookIds: [bookA.id] },
    })).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
  }, 30_000)

  it('默认排除 deletedAt 非空书籍，支持 includeDeleted 显式查询，恢复后立即可见', async () => {
    const { context, runtime, importer, waitReady } = await setupRuntime()

    const fileActive = path.join(root, '晴空书.txt')
    const fileTrashed = path.join(root, '孤灯集.txt')
    await files.writeFile(fileActive, '第一章 晨光\n\n星火照亮山谷。\n', 'utf8')
    await files.writeFile(fileTrashed, '第一章 晚风\n\n星火映照旧檐。\n', 'utf8')

    const activeBook = await importer.import(fileActive)
    const trashedBook = await importer.import(fileTrashed)
    await waitReady([activeBook.id, trashedBook.id])

    // 移入回收站
    const deleted = await context.books.softDelete(trashedBook.id)

    // 默认查询排除回收站书籍，也不计入 coverage
    const defaultPage = await runtime.service.query({
      schemaVersion: 1,
      scope: { kind: 'library' },
      keyword: '星火',
    })
    expect(defaultPage.state).toBe('ready')
    expect(defaultPage.coverage).toEqual({ indexedBooks: 1, pendingBooks: 0, failedBooks: 0, unsupportedBooks: 0 })
    expect(defaultPage.items.map(item => item.bookId)).toEqual([activeBook.id])

    // 显式按 bookIds 指定回收站书籍，默认仍被排除
    const directTrashedDefault = await runtime.service.query({
      schemaVersion: 1,
      scope: { kind: 'library' },
      keyword: '星火',
      filters: { bookIds: [trashedBook.id] },
    })
    expect(directTrashedDefault.state).toBe('ready')
    expect(directTrashedDefault.total).toBe(0)
    expect(directTrashedDefault.coverage.indexedBooks).toBe(0)

    // 显式 includeDeleted: true 时可检索回收站书籍
    const withDeleted = await runtime.service.query({
      schemaVersion: 1,
      scope: { kind: 'library' },
      keyword: '星火',
      filters: { includeDeleted: true },
    })
    expect(withDeleted.state).toBe('ready')
    expect(withDeleted.coverage.indexedBooks).toBe(2)
    expect(new Set(withDeleted.items.map(item => item.bookId))).toEqual(new Set([activeBook.id, trashedBook.id]))

    // 从回收站恢复后，默认搜索立即再次包含该书
    context.books.restoreFromTrash(trashedBook.id, deleted.deletedAt)
    const afterRestore = await runtime.service.query({
      schemaVersion: 1,
      scope: { kind: 'library' },
      keyword: '星火',
    })
    expect(afterRestore.state).toBe('ready')
    expect(afterRestore.coverage.indexedBooks).toBe(2)
    expect(new Set(afterRestore.items.map(item => item.bookId))).toEqual(new Set([activeBook.id, trashedBook.id]))
  }, 30_000)
})
