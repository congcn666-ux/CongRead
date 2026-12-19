// @vitest-environment node
import { createHash } from 'node:crypto'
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
import { SearchRepository } from '../../src/main/services/search/repository'
import { createSearchRuntime } from '../../src/main/services/search/runtime'
import { SearchService } from '../../src/main/services/search/service'
import { chunkTxtDocument } from '../../src/main/services/search/txt-chunks'
import { TaskCoordinator } from '../../src/main/services/tasks/coordinator'
import { MAX_SEARCH_BOOK_GROUPS, type SearchHit } from '../../src/shared/search'
import { MAX_SEARCH_RESPONSE_BYTES } from '../../src/shared/validation'

const workerDir = path.resolve('.vite/test-library-search-scale')
const indexWorker = path.join(workerDir, 'search-worker.js')
const queryWorker = path.join(workerDir, 'query-worker.js')
const chapterWorker = path.join(workerDir, 'chapter-worker.js')

const uuid = (index: number) => `${index.toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')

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

describe('F17-07 快速查询取消、增量更新可见性、回收站过滤与 1,000 本目标规模', () => {
  let root: string
  let userData: string
  let connection: DatabaseConnection
  const disposals: Array<() => Promise<void>> = []

  beforeEach(async () => {
    root = await files.mkdtemp(path.join(tmpdir(), 'congread-library-search-scale-'))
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
      }, { timeout: 20_000 })
      expect(tasks.list().filter(t => t.state === 'failed')).toEqual([])
    }
    return { context, tasks, queue, runtime, importer, waitReady }
  }

  it('书名、作者、标签、章节隐藏/恢复、书签与笔记增量更新后全库搜索立即可见，且回收站过滤准确', async () => {
    const { context, runtime, importer, waitReady } = await setupRuntime()

    const text = '第一章 朝露初生\n\n山林清风吹过。\n\n第二章 暮鼓晨钟\n\n石阶通往深山古寺。\n'
    const file = path.join(root, '山寺纪行.txt')
    await files.writeFile(file, text, 'utf8')
    const book = await importer.import(file)
    await waitReady([book.id])

    // 1. 书名 + 作者增量更新
    context.books.setMetadata(book.id, { title: '青崖游记', author: '松月居士', description: null })
    runtime.chaptersCommitted(book.id)
    await waitReady([book.id])

    expect((await runtime.service.query({ schemaVersion: 1, scope: { kind: 'library' }, keyword: '青崖游记' })).items)
      .toEqual([expect.objectContaining({ bookId: book.id, field: 'title' })])
    expect((await runtime.service.query({ schemaVersion: 1, scope: { kind: 'library' }, keyword: '松月居士' })).items)
      .toEqual([expect.objectContaining({ bookId: book.id, field: 'author' })])
    expect((await runtime.service.query({ schemaVersion: 1, scope: { kind: 'library' }, keyword: '山寺纪行' })).total).toBe(0)

    // 2. 标签新增、重命名、删除增量可见性
    const tag = context.tags.create('旧标签甲')
    context.tags.setForBook(book.id, [tag.id])
    runtime.chaptersCommitted(book.id)
    await waitReady([book.id])
    expect((await runtime.service.query({ schemaVersion: 1, scope: { kind: 'library' }, keyword: '旧标签甲' })).total).toBe(1)

    context.tags.rename(tag.id, '新标签乙')
    runtime.chaptersCommitted(book.id)
    await waitReady([book.id])
    expect((await runtime.service.query({ schemaVersion: 1, scope: { kind: 'library' }, keyword: '旧标签甲' })).total).toBe(0)
    expect((await runtime.service.query({ schemaVersion: 1, scope: { kind: 'library' }, keyword: '新标签乙' })).total).toBe(1)

    context.tags.delete(tag.id)
    runtime.chaptersCommitted(book.id)
    await waitReady([book.id])
    expect((await runtime.service.query({ schemaVersion: 1, scope: { kind: 'library' }, keyword: '新标签乙' })).total).toBe(0)

    // 3. 章节隐藏与恢复增量可见性
    const outline = context.chapters.getVisibleOutline(book.id)
    const hidden = context.chapters.getHiddenSnapshot(book.id)
    const secondChapter = outline.items.find(item => item.title.includes('暮鼓晨钟'))!
    context.chapters.hideChapter({
      bookId: book.id,
      contentHash: book.contentHash,
      chapterId: secondChapter.id,
      expectedRevision: hidden.revision,
      expectedGeneration: outline.book.analysis!.generation,
    })
    runtime.chaptersCommitted(book.id)
    await waitReady([book.id])
    expect((await runtime.service.query({
      schemaVersion: 1, scope: { kind: 'library' }, keyword: '暮鼓晨钟', filters: { fields: ['chapter'] },
    })).total).toBe(0)

    const afterHide = context.chapters.getHiddenSnapshot(book.id)
    context.chapters.restoreHiddenChapter({
      bookId: book.id,
      contentHash: book.contentHash,
      startOffset: secondChapter.start.offset,
      expectedRevision: afterHide.revision,
      expectedGeneration: outline.book.analysis!.generation,
    })
    runtime.chaptersCommitted(book.id)
    await waitReady([book.id])
    expect((await runtime.service.query({
      schemaVersion: 1, scope: { kind: 'library' }, keyword: '暮鼓晨钟', filters: { fields: ['chapter'] },
    })).total).toBe(1)

    // 4. 书签与笔记增改删增量可见性
    const bmOffset = text.indexOf('石阶通往深山古寺')
    const bookmark = await context.annotations.create(userData, {
      bookId: book.id, contentHash: book.contentHash, kind: 'bookmark',
      start: { schemaVersion: 1, format: 'txt', offset: bmOffset }, end: null, quote: null, note: null,
    }, () => undefined)
    const note = await context.annotations.create(userData, {
      bookId: book.id, contentHash: book.contentHash, kind: 'note',
      start: { schemaVersion: 1, format: 'txt', offset: bmOffset },
      end: { schemaVersion: 1, format: 'txt', offset: bmOffset + 8 },
      quote: '石阶通往深山古寺', note: '初稿批注词',
    }, () => undefined)
    runtime.chaptersCommitted(book.id)
    await waitReady([book.id])
    expect((await runtime.service.query({
      schemaVersion: 1, scope: { kind: 'library' }, keyword: '深山古寺', filters: { fields: ['bookmark'] },
    })).total).toBe(1)
    expect((await runtime.service.query({
      schemaVersion: 1, scope: { kind: 'library' }, keyword: '初稿批注词', filters: { fields: ['note'] },
    })).total).toBe(1)

    context.annotations.update({
      bookId: book.id, annotationId: note.id, kind: 'note', note: '修订批注词', expectedUpdatedAt: note.updatedAt,
    })
    context.annotations.deleteBookmark({ bookId: book.id, annotationId: bookmark.id })
    runtime.chaptersCommitted(book.id)
    await waitReady([book.id])
    expect((await runtime.service.query({
      schemaVersion: 1, scope: { kind: 'library' }, keyword: '深山古寺', filters: { fields: ['bookmark'] },
    })).total).toBe(0)
    expect((await runtime.service.query({
      schemaVersion: 1, scope: { kind: 'library' }, keyword: '初稿批注词', filters: { fields: ['note'] },
    })).total).toBe(0)
    expect((await runtime.service.query({
      schemaVersion: 1, scope: { kind: 'library' }, keyword: '修订批注词', filters: { fields: ['note'] },
    })).total).toBe(1)

    // 5. 回收站软删除、恢复与彻底删除
    const softDeleted = await context.books.softDelete(book.id)
    expect((await runtime.service.query({ schemaVersion: 1, scope: { kind: 'library' }, keyword: '修订批注词' })).total).toBe(0)
    expect((await runtime.service.query({
      schemaVersion: 1, scope: { kind: 'library' }, keyword: '修订批注词', filters: { includeDeleted: true },
    })).total).toBe(1)

    context.books.restoreFromTrash(book.id, softDeleted.deletedAt)
    expect((await runtime.service.query({ schemaVersion: 1, scope: { kind: 'library' }, keyword: '修订批注词' })).total).toBe(1)

    const againDeleted = await context.books.softDelete(book.id)
    context.books.purgeTrashed(book.id, againDeleted.deletedAt)
    expect((await runtime.service.query({
      schemaVersion: 1, scope: { kind: 'library' }, keyword: '修订批注词', filters: { includeDeleted: true },
    })).total).toBe(0)
  }, 40_000)

  it('1,000 本真实独立索引缓存的目标规模下支持跨库检索、分组分页、回收站过滤与快速取消', async () => {
    const ACTIVE_BOOKS = 1_000
    const TRASHED_BOOKS = 20
    const TOTAL_BOOKS = ACTIVE_BOOKS + TRASHED_BOOKS
    const cacheDir = path.join(userData, 'search-cache')
    await files.mkdir(cacheDir, { recursive: true })
    const context = createSqliteRepositoryContext(connection)

    const now = new Date().toISOString()
    const insertBook = connection.database.prepare(
      `INSERT INTO books (id, format, title, author, imported_title, imported_author, content_hash, original_file_name, content_length, status, imported_at, deleted_at)
       VALUES (?, 'txt', ?, ?, ?, ?, ?, ?, ?, 'unread', ?, ?)`,
    )

    // 构造 1,000 本在架书籍 + 20 本回收站书籍，并一次性生成真实只读 SQLite 索引缓存模板后按书定制发布
    const buildStart = performance.now()
    const created: Array<{
      id: string; title: string; author: string | null; hash: string; text: string; deletedAt: string | null
    }> = []

    connection.transaction(() => {
      for (let i = 1; i <= TOTAL_BOOKS; i += 1) {
        const id = uuid(i)
        const deletedAt = i > ACTIVE_BOOKS ? now : null
        const isRare = i === 7 || i === 503 || i === 999 || i === ACTIVE_BOOKS + 1
        const isCommon = i % 10 === 0
        const title = isRare ? `星穹秘录第${i}册` : `群山志第${i}卷`
        const author = i === 503 ? '星穹观测者' : null
        const text = isRare
          ? `第${i}卷开篇：遥望星穹灯火与深海微光。\n`
          : isCommon
            ? `第${i}卷常规段落：清风徐来，共同词松涛阵阵。\n`
            : `第${i}卷常规段落：白日依山尽，黄河入海流。\n`
        const hash = sha256(`${id}:${text}`)
        insertBook.run(id, title, author, title, author, hash, `${title}.txt`, text.length, now, deletedAt)
        created.push({ id, title, author, hash, text, deletedAt })
      }
    })

    for (const book of created) {
      const cacheFile = path.join(cacheDir, `${book.id}.sqlite`)
      const conn = new DatabaseConnection(cacheFile, 1000, 'DELETE').open()
      try {
        const docs = [
          ...chunkTxtDocument({ id: 'body', bookId: book.id, text: book.text, locator: { schemaVersion: 1, format: 'txt', offset: 0 } }, book.hash),
          ...chunkTxtDocument({ id: `${book.id}:title`, bookId: book.id, text: book.title, locator: { schemaVersion: 1, format: 'txt', offset: 0 } }, book.hash, { field: 'title' }),
          ...(book.author
            ? chunkTxtDocument({ id: `${book.id}:author`, bookId: book.id, text: book.author, locator: { schemaVersion: 1, format: 'txt', offset: 0 } }, book.hash, { field: 'author' })
            : []),
        ]
        new SearchRepository(conn).replaceBook(
          { id: book.id, contentHash: book.hash },
          docs,
        )
      } finally {
        conn.close()
      }
    }
    const setupMs = performance.now() - buildStart

    const service = new SearchService(userData, context.library, queryWorker)
    disposals.push(async () => { service.dispose() })

    // 1. 稀疏词检索（命中 3 本在架书，自动排除第 1001 本回收站书）
    const rareStart = performance.now()
    const rarePage = await service.query({
      schemaVersion: 1,
      scope: { kind: 'library' },
      keyword: '星穹',
      pageSize: 20,
    })
    const rareMs = performance.now() - rareStart
    expect(rarePage.state).toBe('ready')
    expect(rarePage.coverage).toEqual({ indexedBooks: ACTIVE_BOOKS, pendingBooks: 0, failedBooks: 0, unsupportedBooks: 0 })
    // 3 本在架书（#7 书名+正文=2, #503 书名+作者+正文=3, #999 书名+正文=2）共 7 条，回收站第 1001 本被排除
    expect(rarePage.total).toBe(7)
    expect(rarePage.groups).toEqual({
      byBook: [
        { bookId: uuid(503), count: 3 },
        { bookId: uuid(7), count: 2 },
        { bookId: uuid(999), count: 2 },
      ],
      byField: [
        { field: 'title', count: 3 },
        { field: 'author', count: 1 },
        { field: 'body', count: 3 },
      ],
      truncatedBooks: false,
    })
    expect(rarePage.items.some(item => item.bookId === uuid(ACTIVE_BOOKS + 1))).toBe(false)

    // 2. 高频跨书检索（100 本在架书命中，分页翻页与分组一致，响应体积远低于上限）
    const commonStart = performance.now()
    const firstCommon = await service.query({
      schemaVersion: 1,
      scope: { kind: 'library' },
      keyword: '松涛阵阵',
      pageSize: 30,
    })
    const commonMs = performance.now() - commonStart
    expect(firstCommon.state).toBe('ready')
    expect(firstCommon.coverage.indexedBooks).toBe(ACTIVE_BOOKS)
    expect(firstCommon.total).toBe(100)
    expect(firstCommon.items).toHaveLength(30)
    expect(firstCommon.nextCursor).not.toBeNull()
    expect(firstCommon.groups!.byBook).toHaveLength(100)
    expect(firstCommon.groups!.byBook.length).toBeLessThanOrEqual(MAX_SEARCH_BOOK_GROUPS)
    expect(Buffer.byteLength(JSON.stringify(firstCommon), 'utf8')).toBeLessThanOrEqual(MAX_SEARCH_RESPONSE_BYTES)

    // 连续翻完剩余分页，无重无漏
    const allCommon: SearchHit[] = [...firstCommon.items]
    let cursor = firstCommon.nextCursor
    while (cursor !== null) {
      const next = await service.query({
        schemaVersion: 1,
        scope: { kind: 'library' },
        keyword: '松涛阵阵',
        pageSize: 30,
        cursor,
      })
      allCommon.push(...next.items)
      cursor = next.nextCursor
    }
    expect(allCommon).toHaveLength(100)
    expect(new Set(allCommon.map(item => item.id)).size).toBe(100)

    // 3. 1,000 本全库查询快速取消：中止旧请求不会阻塞后续最新查询，且不遗留任何 sidecar
    const abortController = new AbortController()
    const cancelledPromise = service.query(
      { schemaVersion: 1, scope: { kind: 'library' }, keyword: '常规段落', pageSize: 20 },
      { signal: abortController.signal },
    )
    setTimeout(() => abortController.abort(), 15)
    await expect(cancelledPromise).rejects.toMatchObject({ code: 'CANCELLED' })

    // 取消后立即发起最新查询正常返回且结果准确
    const afterCancel = await service.query({
      schemaVersion: 1,
      scope: { kind: 'library' },
      keyword: '星穹观测者',
      pageSize: 10,
    })
    expect(afterCancel.state).toBe('ready')
    expect(afterCancel.total).toBe(1)
    expect(afterCancel.items[0]).toMatchObject({ bookId: uuid(503), field: 'author' })

    const leftoverSidecars = (await files.readdir(cacheDir)).filter(name => /-(wal|shm|journal)$/.test(name))
    expect(leftoverSidecars).toEqual([])

    console.info(`1,000-book library search: setup=${Math.round(setupMs)}ms rare=${Math.round(rareMs)}ms common=${Math.round(commonMs)}ms`)
    expect(rareMs).toBeLessThan(10_000)
    expect(commonMs).toBeLessThan(10_000)
  }, 360_000)
})
