// @vitest-environment node
import * as files from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { build } from 'vite'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { epubFixture } from '../fixtures/epub'
import { createEpubLocator } from '../../src/shared/locator'
import { DatabaseConnection } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { EpubBookStore } from '../../src/main/formats/epub/store'
import { BookImportService } from '../../src/main/services/book-import-service'
import { PostImportQueue } from '../../src/main/services/import/post-processing-queue'
import { recoverImports } from '../../src/main/services/import/recovery'
import { createIndexProcessor } from '../../src/main/services/search/index-processor'
import { createSearchRuntime } from '../../src/main/services/search/runtime'
import { TaskCoordinator } from '../../src/main/services/tasks/coordinator'

const workerDir = path.resolve('.vite/test-epub-reading-flow')
const indexWorker = path.join(workerDir, 'search-worker.js')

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

describe('F19-08 EPUB 全栈导入、搜索索引、书签批注与重启续读闭环', () => {
  let root: string
  let userData: string
  let dbPath: string
  let connection: DatabaseConnection | null = null
  const cleanups: Array<() => Promise<void> | void> = []

  beforeEach(async () => {
    root = await files.mkdtemp(path.join(tmpdir(), 'congread-epub-flow-'))
    userData = path.join(root, 'user-data')
    await files.mkdir(userData, { recursive: true })
    dbPath = path.join(userData, 'congread.sqlite')
  })

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
    connection?.close()
    connection = null
    await files.rm(root, { recursive: true, force: true })
  })

  it('完成 EPUB 导入去重、全文/全库搜索、书签与批注 CRUD 导出、进度持久化与冷重启续读', async () => {
    connection = new DatabaseConnection(dbPath).open()
    const repositories = createSqliteRepositoryContext(connection)
    const coordinator = new TaskCoordinator()
    const epubStore = new EpubBookStore(userData)
    const queue = new PostImportQueue(userData, repositories.library, coordinator)
    const indexProcessor = createIndexProcessor(userData, repositories.library, indexWorker, { epubStore })
    queue.register('index', indexProcessor)
    const searchRuntime = createSearchRuntime(userData, repositories.library, workerDir, coordinator, queue, {
      supportedFormats: ['txt', 'epub'],
      epubStore,
    })
    cleanups.push(() => {
      queue.dispose()
      searchRuntime.dispose()
      epubStore.clear()
    })

    const sourceFile = path.join(root, 'coast.epub')
    const originalBytes = epubFixture('epub3')
    await files.writeFile(sourceFile, originalBytes)

    const service = new BookImportService(userData, repositories.library, queue, { epubStore })
    const imported = await service.import(sourceFile)
    expect(imported).toMatchObject({
      format: 'epub',
      title: '潮声手记',
      author: '岑舟',
      description: '两段海岸笔记。',
    })
    expect(imported.progress.locator).toEqual(createEpubLocator('epubcfi(/6/2!/4)', 0))
    const cached = await epubStore.open(imported.id)
    await expect(epubStore.open(imported.id, AbortSignal.abort())).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(await epubStore.open(imported.id)).toBe(cached)
    // 原始文件不被修改
    expect((await files.readFile(sourceFile)).equals(originalBytes)).toBe(true)

    // 换名重复导入按内容摘要去重
    const renamedCopy = path.join(root, 'coast-copy.epub')
    await files.writeFile(renamedCopy, originalBytes)
    await expect(service.import(renamedCopy)).rejects.toMatchObject({ code: 'DUPLICATE_BOOK' })

    // 读取 EPUB 净化载荷与多级目录
    const opened = await service.read(imported.id)
    expect(opened.epub?.chapters).toHaveLength(2)
    expect(opened.epub?.navigation.map(item => [item.title, item.level])).toEqual([['渡口', 0], ['灯塔', 1]])

    // 等待 BookImportService.import 通过 PostImportQueue 自动派发的真实 FTS5 搜索索引完成
    await vi.waitFor(async () => {
      const status = await searchRuntime.service.getStatus(imported.id)
      expect(status.state).toBe('ready')
    }, { timeout: 10_000 })

    // 单书正文搜索（含中文与 Emoji）
    const bodySearch = await searchRuntime.service.query({
      schemaVersion: 1,
      scope: { kind: 'book', bookId: imported.id },
      keyword: '灯塔先眨了眼',
      filters: { fields: ['body'] },
      navigation: true,
    })
    expect(bodySearch.state).toBe('ready')
    expect(bodySearch.total).toBe(1)
    expect(bodySearch.items[0]).toMatchObject({
      bookId: imported.id,
      field: 'body',
      locator: { format: 'epub', spineIndex: 1, cfi: 'epubcfi(/6/4!/4)' },
    })

    // 全书库按 EPUB 格式筛选搜索书名/作者/目录/正文
    const librarySearch = await searchRuntime.service.query({
      schemaVersion: 1,
      scope: { kind: 'library' },
      keyword: '潮声',
      filters: { formats: ['epub'] },
    })
    expect(librarySearch.state).toBe('ready')
    expect(librarySearch.total).toBe(1)
    expect(librarySearch.items[0]?.field).toBe('title')

    const chapterSearch = await searchRuntime.service.query({
      schemaVersion: 1,
      scope: { kind: 'library' },
      keyword: '渡口',
      filters: { formats: ['epub'], fields: ['chapter'] },
    })
    expect(chapterSearch.total).toBe(1)
    expect(chapterSearch.items[0]?.locator).toMatchObject({ format: 'epub', spineIndex: 0, cfi: 'epubcfi(/6/2!/4/2[pier])' })

    // 书签创建、幂等去重、分页读取与删除
    const lampLocator = createEpubLocator('epubcfi(/6/4!/4/2[lamp])', 1, { exact: '灯塔' })
    const bookmark = await repositories.annotations.create(userData, {
      bookId: imported.id,
      contentHash: imported.contentHash,
      kind: 'bookmark',
      start: lampLocator,
      end: null,
      quote: '灯塔',
      note: null,
    }, () => undefined, epubStore)
    expect(bookmark.chapterTitle).toBe('灯塔')
    expect(bookmark.start).toEqual(lampLocator)

    const duplicateBookmark = await repositories.annotations.create(userData, {
      bookId: imported.id,
      contentHash: imported.contentHash,
      kind: 'bookmark',
      start: lampLocator,
      end: null,
      quote: '灯塔',
      note: null,
    }, () => undefined, epubStore)
    expect(duplicateBookmark.id).toBe(bookmark.id)

    // 划线与笔记批注创建、更新、防伪造原文与导出
    const markStart = createEpubLocator('epubcfi(/6/4!/4/4/1:0)', 1, { exact: '灯塔先眨了眼' })
    const markEnd = createEpubLocator('epubcfi(/6/4!/4/4/1:10)', 1)
    const noteRecord = await repositories.annotations.create(userData, {
      bookId: imported.id,
      contentHash: imported.contentHash,
      kind: 'note',
      start: markStart,
      end: markEnd,
      quote: '灯塔先眨了眼',
      note: '海边黄昏意象',
    }, () => undefined, epubStore)
    expect(noteRecord.chapterTitle).toBe('灯塔')
    expect(noteRecord.note).toBe('海边黄昏意象')

    await expect(repositories.annotations.create(userData, {
      bookId: imported.id,
      contentHash: imported.contentHash,
      kind: 'highlight',
      start: markStart,
      end: markEnd,
      quote: '伪造的不存在正文',
      note: null,
    }, () => undefined, epubStore)).rejects.toThrow()

    const updatedNote = repositories.annotations.update({
      bookId: imported.id,
      annotationId: noteRecord.id,
      kind: 'note',
      note: '修订后的读后感',
      expectedUpdatedAt: noteRecord.updatedAt,
    })
    expect(updatedNote.note).toBe('修订后的读后感')

    const exported = repositories.annotations.exportBook(imported.id)
    expect(exported.title).toBe('潮声手记')
    expect(exported.author).toBe('岑舟')
    expect(exported.entries).toHaveLength(2)
    expect(exported.entries.map(e => e.kind)).toEqual(['bookmark', 'note'])

    expect(repositories.annotations.deleteBookmark({ bookId: imported.id, annotationId: bookmark.id })).toBe(true)
    expect(repositories.annotations.deleteMark({
      bookId: imported.id,
      annotationId: updatedNote.id,
      expectedUpdatedAt: updatedNote.updatedAt,
    })).toBe(true)

    // 保存真实 EPUB 阅读进度，关闭数据库模拟冷重启后验证续读位置完整保留
    const savedLocator = createEpubLocator('epubcfi(/6/4!/4/4)', 1, { exact: '暮色里，灯塔先眨了眼。' })
    await repositories.library.updateProgress(imported.id, 0, savedLocator, 68.5)
    searchRuntime.dispose()
    queue.dispose()
    connection.close()
    connection = null

    connection = new DatabaseConnection(dbPath).open()
    const restarted = createSqliteRepositoryContext(connection)
    const recoveredSummary = await recoverImports(userData, restarted.library)
    expect(recoveredSummary).toEqual({ recovered: 0, cleaned: 0 })
    const resumedBook = await restarted.library.get(imported.id)
    expect(resumedBook.format).toBe('epub')
    expect(resumedBook.progress.percentage).toBe(68.5)
    expect(resumedBook.progress.locator).toEqual(savedLocator)
  })
})
