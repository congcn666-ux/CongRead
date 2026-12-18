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
import { libraryGeneration, queryCachedLibrary, type LibraryQueryEntry } from '../../src/main/services/search/query-library'
import { TaskCoordinator } from '../../src/main/services/tasks/coordinator'
import { MAX_SEARCH_SNIPPET_LENGTH, parseSearchQuery, type SearchHit } from '../../src/shared/search'
import { MAX_SEARCH_RESPONSE_BYTES } from '../../src/shared/validation'

const workerDir = path.resolve('.vite/test-library-search-pagination')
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

describe('F17-03 全书库分页、分组、稳定排序与片段/总返回大小上限', () => {
  let root: string
  let userData: string
  let connection: DatabaseConnection
  const disposals: Array<() => Promise<void>> = []

  beforeEach(async () => {
    root = await files.mkdtemp(path.join(tmpdir(), 'congread-library-search-page-'))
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

  it('跨多书分页与单次完整结果严格一致，按稳定序排列并返回准确按书/按类型分组', async () => {
    const { context, runtime, importer, waitReady } = await setupRuntime()

    const padding = '星辰大海远航日志🚀'.repeat(40)
    const file1 = path.join(root, '云端之城.txt')
    const file2 = path.join(root, '云端旧梦.txt')
    const file3 = path.join(root, '山海漫游.txt')
    const text1 = `第一章 云端起点\n\n${padding}云端一${padding}云端二${padding}\n`
    const text2 = `第一章 云端回响\n\n云端甲与云端乙在云端丙相遇。\n`
    const text3 = `第一章 山风\n\n山谷之间只有云端微光。\n`
    await files.writeFile(file1, text1, 'utf8')
    await files.writeFile(file2, text2, 'utf8')
    await files.writeFile(file3, text3, 'utf8')

    const b1 = await importer.import(file1)
    const b2 = await importer.import(file2)
    const b3 = await importer.import(file3)
    await waitReady([b1.id, b2.id, b3.id])

    context.books.setMetadata(b3.id, { title: '山海漫游', author: '云端行者', description: null })
    const noteStart = text3.indexOf('微光')
    await context.annotations.create(userData, {
      bookId: b3.id,
      contentHash: b3.contentHash,
      kind: 'note',
      start: { schemaVersion: 1, format: 'txt', offset: noteStart },
      end: { schemaVersion: 1, format: 'txt', offset: noteStart + 2 },
      quote: '微光',
      note: '云端记事',
    }, () => undefined)
    runtime.chaptersCommitted(b3.id)
    await waitReady([b1.id, b2.id, b3.id])

    const full = await runtime.service.query({
      schemaVersion: 1,
      scope: { kind: 'library' },
      keyword: '云端',
      pageSize: 100,
    })
    expect(full.state).toBe('ready')
    expect(full.nextCursor).toBeNull()
    expect(full.total).toBe(full.items.length)
    expect(full.total).toBeGreaterThanOrEqual(10)
    expect(full.groups).toBeDefined()
    expect(full.groups!.truncatedBooks).toBe(false)

    // 校验所有片段长度受限且响应体积在上限内
    for (const item of full.items) {
      expect(item.snippet.text.length).toBeLessThanOrEqual(MAX_SEARCH_SNIPPET_LENGTH)
      expect(item.snippet.text.isWellFormed()).toBe(true)
    }
    expect(Buffer.byteLength(JSON.stringify(full), 'utf8')).toBeLessThanOrEqual(MAX_SEARCH_RESPONSE_BYTES)

    // 校验严格稳定排序：bookId -> field -> sourceId -> matchOffset
    const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
    for (let i = 1; i < full.items.length; i += 1) {
      const prev = full.items[i - 1]!
      const curr = full.items[i]!
      const order = cmp(prev.bookId, curr.bookId)
        || cmp(prev.field, curr.field)
        || cmp(prev.sourceId, curr.sourceId)
        || (prev.matchOffset - curr.matchOffset)
      expect(order).toBeLessThan(0)
    }

    // 校验按书分组（按命中数降序、同数按 bookId 升序）与按类型分组（按 SEARCH_FIELDS 固定顺序）
    const expectedBookCounts = new Map<string, number>()
    const expectedFieldCounts = new Map<string, number>()
    for (const item of full.items) {
      expectedBookCounts.set(item.bookId, (expectedBookCounts.get(item.bookId) ?? 0) + 1)
      expectedFieldCounts.set(item.field, (expectedFieldCounts.get(item.field) ?? 0) + 1)
    }
    expect(full.groups!.byBook).toEqual(
      [...expectedBookCounts.entries()]
        .sort((a, b) => (b[1] - a[1]) || cmp(a[0], b[0]))
        .map(([bookId, count]) => ({ bookId, count })),
    )
    expect(full.groups!.byField.reduce((sum, entry) => sum + entry.count, 0)).toBe(full.total)
    for (const entry of full.groups!.byField) {
      expect(entry.count).toBe(expectedFieldCounts.get(entry.field))
    }

    // 以 pageSize = 3 连续翻页，拼接结果与单次全量结果逐条完全一致，且每页分组一致
    const paged: SearchHit[] = []
    let cursor: string | null = null
    let pages = 0
    do {
      const page = await runtime.service.query({
        schemaVersion: 1,
        scope: { kind: 'library' },
        keyword: '云端',
        pageSize: 3,
        cursor,
      })
      expect(page.total).toBe(full.total)
      expect(page.indexGeneration).toBe(full.indexGeneration)
      expect(page.groups).toEqual(full.groups)
      paged.push(...page.items)
      cursor = page.nextCursor
      pages += 1
    } while (cursor !== null)

    expect(pages).toBe(Math.ceil(full.total! / 3))
    expect(paged).toEqual(full.items)

    // 修改任一书元数据后，旧分页游标因 generation 变更立即失效
    const firstPage = await runtime.service.query({
      schemaVersion: 1,
      scope: { kind: 'library' },
      keyword: '云端',
      pageSize: 2,
    })
    context.books.setMetadata(b1.id, { title: '云端之城改', author: null, description: null })
    runtime.chaptersCommitted(b1.id)
    await waitReady([b1.id])
    await expect(runtime.service.query({
      schemaVersion: 1,
      scope: { kind: 'library' },
      keyword: '云端',
      pageSize: 2,
      cursor: firstPage.nextCursor,
    })).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
  }, 30_000)

  it('单页序列化体积触达字节预算时提前截断并通过游标无损翻页', async () => {
    const { context, runtime, importer, waitReady } = await setupRuntime()
    const file = path.join(root, '大页测试.txt')
    const text = Array.from({ length: 12 }, (_, i) => `段落${i}：${'甲'.repeat(80)}星火${'乙'.repeat(80)}`).join('\n')
    await files.writeFile(file, text, 'utf8')
    const book = await importer.import(file)
    await waitReady([book.id])

    const snap = await context.library.getSearchSnapshot(book.id)
    const chapters = createChapterSearchSourceReader(
      context.chapters,
      id => context.annotations.searchMarks(id),
      id => context.tags.searchTags(id),
      id => context.annotations.searchBookmarks(id),
      id => context.books.readAuthor(id),
    )(book.id)
    const cacheFile = path.join(userData, 'search-cache', `${book.id}.sqlite`)
    const stat = await files.lstat(cacheFile, { bigint: true })
    const entry: LibraryQueryEntry = {
      filename: cacheFile,
      dev: String(stat.dev),
      ino: String(stat.ino),
      book: { ...snap.book, chapterRevision: chapters.revision },
    }
    const baseCoverage = { pendingBooks: 0, failedBooks: 0, unsupportedBooks: 0 }
    const generation = libraryGeneration([entry], baseCoverage)

    // 刻意设置紧凑字节上限 1,600 字节（远小于 12 条命中的体积），验证自动截断并续页不重不漏
    const collected: SearchHit[] = []
    let cursor: string | null = null
    let pageCount = 0
    do {
      const parsed = parseSearchQuery({
        schemaVersion: 1,
        scope: { kind: 'library' },
        keyword: '星火',
        pageSize: 100,
        cursor,
      })
      const page = queryCachedLibrary([entry], parsed, baseCoverage, generation, () => undefined, { maxPageBytes: 1_600 })
      expect(page.items.length).toBeGreaterThanOrEqual(1)
      expect(page.items.length).toBeLessThan(12)
      expect(page.total).toBe(12)
      collected.push(...page.items)
      cursor = page.nextCursor
      pageCount += 1
    } while (cursor !== null)

    expect(pageCount).toBeGreaterThan(1)
    expect(collected).toHaveLength(12)
    expect(new Set(collected.map(item => item.id)).size).toBe(12)
  }, 30_000)
})
