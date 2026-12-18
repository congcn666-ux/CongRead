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
import { assertSearchCacheIntegrity } from '../../src/main/services/search/integrity'
import { indexExpectedFacts } from '../../src/main/services/search/worker-protocol'
import type { SearchField } from '../../src/shared/search'

const workerDir = path.resolve('.vite/test-library-search-fields')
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

describe('F17-01 全书库查询覆盖书名、作者、标签、章节、正文、书签和笔记', () => {
  let root: string
  let userData: string
  let connection: DatabaseConnection
  const disposals: Array<() => Promise<void>> = []

  beforeEach(async () => {
    root = await files.mkdtemp(path.join(tmpdir(), 'congread-library-search-fields-'))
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
    return { context, tasks, queue, runtime, importer, waitReady }
  }

  it('跨多本书一次性搜出书名、作者、标签、章节、正文、书签和笔记全部 7 类字段', async () => {
    const { context, runtime, importer, waitReady } = await setupRuntime()

    const firstText = '第一章 星河启航\n\n船队穿越星河雾海，向着远方的灯塔驶去。\n'
    const secondText = '第一章 孤峰雪夜\n\n山腰松林间有一处避风木屋，可供过客歇脚。\n'
    const firstFile = path.join(root, '星河志.txt')
    const secondFile = path.join(root, '山居记.txt')
    await files.writeFile(firstFile, firstText, 'utf8')
    await files.writeFile(secondFile, secondText, 'utf8')

    const first = await importer.import(firstFile)
    const second = await importer.import(secondFile)
    await waitReady([first.id, second.id])

    // 设置作者、标签、书签和笔记，全部包含共享关键词“星河”以验证 7 类字段跨书统一命中
    context.books.setMetadata(second.id, { title: '山居记', author: '星河居士', description: null })
    const tag = context.tags.create('星河典藏')
    context.tags.setForBook(second.id, [tag.id])
    const bookmarkOffset = firstText.indexOf('船队穿越星河雾海')
    const bookmark = await context.annotations.create(userData, {
      bookId: first.id,
      contentHash: first.contentHash,
      kind: 'bookmark',
      start: { schemaVersion: 1, format: 'txt', offset: bookmarkOffset },
      end: null,
      quote: null,
      note: null,
    }, () => undefined)
    const noteStart = secondText.indexOf('避风木屋')
    await context.annotations.create(userData, {
      bookId: second.id,
      contentHash: second.contentHash,
      kind: 'note',
      start: { schemaVersion: 1, format: 'txt', offset: noteStart },
      end: { schemaVersion: 1, format: 'txt', offset: noteStart + 4 },
      quote: '避风木屋',
      note: '此处遥望星河格外清晰',
    }, () => undefined)

    runtime.chaptersCommitted(first.id)
    runtime.chaptersCommitted(second.id)
    await waitReady([first.id, second.id])

    const page = await runtime.service.query({
      schemaVersion: 1,
      scope: { kind: 'library' },
      keyword: '星河',
      pageSize: 50,
    })

    expect(page.state).toBe('ready')
    expect(page.coverage).toEqual({ indexedBooks: 2, pendingBooks: 0, failedBooks: 0, unsupportedBooks: 0 })
    const fields = new Set<SearchField>(page.items.map(item => item.field))
    expect(fields).toEqual(new Set<SearchField>(['title', 'author', 'tag', 'chapter', 'body', 'bookmark', 'note']))
    expect(page.items.find(item => item.field === 'title')).toMatchObject({ bookId: first.id })
    expect(page.items.find(item => item.field === 'author')).toMatchObject({ bookId: second.id })
    expect(page.items.find(item => item.field === 'tag')).toMatchObject({ bookId: second.id })
    expect(page.items.find(item => item.field === 'chapter')).toMatchObject({ bookId: first.id })
    expect(page.items.find(item => item.field === 'body')).toMatchObject({ bookId: first.id })
    expect(page.items.find(item => item.field === 'bookmark')).toMatchObject({
      bookId: first.id,
      locator: { schemaVersion: 1, format: 'txt', offset: bookmarkOffset },
    })
    expect(page.items.find(item => item.field === 'note')).toMatchObject({
      bookId: second.id,
      locator: { schemaVersion: 1, format: 'txt', offset: noteStart },
    })

    // 增量更新：改作者名并删除书签后，旧作者和旧书签消失、新作者立即命中
    context.books.setMetadata(second.id, { title: '山居记', author: '松风道人', description: null })
    expect(context.annotations.deleteBookmark({ bookId: first.id, annotationId: bookmark.id })).toBe(true)
    runtime.chaptersCommitted(first.id)
    runtime.chaptersCommitted(second.id)
    await waitReady([first.id, second.id])

    const afterUpdate = await runtime.service.query({
      schemaVersion: 1,
      scope: { kind: 'library' },
      keyword: '星河',
      pageSize: 50,
    })
    expect(afterUpdate.items.some(item => item.field === 'author')).toBe(false)
    expect(afterUpdate.items.some(item => item.field === 'bookmark')).toBe(false)

    const newAuthor = await runtime.service.query({
      schemaVersion: 1,
      scope: { kind: 'library' },
      keyword: '松风道人',
      filters: { fields: ['author'] },
    })
    expect(newAuthor.state).toBe('ready')
    expect(newAuthor.total).toBe(1)
    expect(newAuthor.items[0]).toMatchObject({ bookId: second.id, field: 'author' })
  }, 30_000)

  it('深校验严格核验作者与书签字段，缓存中篡改或遗漏时拒绝', async () => {
    const { context, runtime, importer, waitReady } = await setupRuntime()
    const text = '第一章 落日\n\n江面泛起金色余晖。\n'
    const file = path.join(root, '江行.txt')
    await files.writeFile(file, text, 'utf8')
    const book = await importer.import(file)
    await waitReady([book.id])

    context.books.setMetadata(book.id, { title: '江行', author: '柳岸', description: null })
    await context.annotations.create(userData, {
      bookId: book.id,
      contentHash: book.contentHash,
      kind: 'bookmark',
      start: { schemaVersion: 1, format: 'txt', offset: text.indexOf('江面泛起') },
      end: null,
      quote: null,
      note: null,
    }, () => undefined)
    runtime.chaptersCommitted(book.id)
    await waitReady([book.id])

    const reader = createChapterSearchSourceReader(
      context.chapters,
      id => context.annotations.searchMarks(id),
      id => context.tags.searchTags(id),
      id => context.annotations.searchBookmarks(id),
      id => context.books.readAuthor(id),
    )
    const sources = reader(book.id)
    const expected = indexExpectedFacts('江行', book.contentLength, sources)
    const cacheFile = path.join(userData, 'search-cache', `${book.id}.sqlite`)
    const copy = path.join(root, 'copy.sqlite')
    await files.copyFile(cacheFile, copy)
    const cacheConn = new DatabaseConnection(copy, 1000, 'DELETE').open()
    try {
      expect(() => assertSearchCacheIntegrity(cacheConn, { id: book.id, contentHash: book.contentHash, ...expected })).not.toThrow()
      cacheConn.database.prepare("UPDATE search_chunks SET body = '篡改作者' WHERE field = 'author'").run()
      expect(() => assertSearchCacheIntegrity(cacheConn, { id: book.id, contentHash: book.contentHash, ...expected })).toThrow()
    } finally {
      cacheConn.close()
    }
  }, 30_000)
})
