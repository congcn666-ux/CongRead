// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DatabaseConnection } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { BookImportService } from '../../src/main/services/book-import-service'
import { MAX_RECOVERY_SCAN_ENTRIES, recoverImports } from '../../src/main/services/import/recovery'
import { importCandidates } from '../../src/main/services/import/selection'
import { ImportWorkspace } from '../../src/main/services/import/workspace'
import { libraryGeneration, queryCachedLibrary, type LibraryQueryEntry } from '../../src/main/services/search/query-library'
import { SearchRepository } from '../../src/main/services/search/repository'
import { chunkTxtDocument } from '../../src/main/services/search/txt-chunks'
import { queryShelf, type ShelfBook, type TrashBook } from '../../src/shared/domain'
import { parseSearchQuery, type SearchHit } from '../../src/shared/search'
import { DEFAULT_LARGE_LIBRARY_SEED, generateSimulatedLibrary, seedLargeLibraryDatabase } from '../fixtures/large-library'
import { seedSearchCache } from '../fixtures/search-cache'

const workspaces: string[] = []

afterEach(async () => {
  while (workspaces.length) {
    await rm(workspaces.pop()!, { recursive: true, force: true })
  }
})

describe('Q24-02 大型书库中断批量导入后恢复并核对去重', () => {
  it('recoverImports 的扫描上限支持万本以上书库而不误报 RESOURCE_EXHAUSTED', () => {
    expect(MAX_RECOVERY_SCAN_ENTRIES).toBeGreaterThanOrEqual(50_000)
  })

  it('在千本模拟书库上中途取消批量导入并清理半导入残留，重启恢复后重试同批文件精确去重', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'congread-q24-import-'))
    workspaces.push(root)
    const userDataRaw = path.join(root, 'userData')
    const batchDirRaw = path.join(root, 'incoming')
    await mkdir(userDataRaw, { recursive: true })
    await mkdir(batchDirRaw, { recursive: true })
    const userData = await realpath(userDataRaw)
    const batchDir = await realpath(batchDirRaw)

    const connection = new DatabaseConnection(path.join(userData, 'library.sqlite'))
    connection.open()
    const context = createSqliteRepositoryContext(connection)
    try {
      const plan = generateSimulatedLibrary({ seed: DEFAULT_LARGE_LIBRARY_SEED, activeCount: 1_000, deletedCount: 10 })
      seedLargeLibraryDatabase(connection, plan)

      // 准备 60 个候选文件：50 本唯一新书 + 10 个与前 10 本内容完全相同的重复文件
      const candidates: Array<{ filePath: string; allowedRoot: string }> = []
      for (let i = 0; i < 50; i += 1) {
        const filePath = path.join(batchDir, `batch-book-${String(i + 1).padStart(2, '0')}.txt`)
        await writeFile(filePath, `第一章 批量样书${i + 1}\n\n这是第 ${i + 1} 本唯一批量测试书籍正文。\n`, 'utf8')
        candidates.push({ filePath, allowedRoot: batchDir })
      }
      for (let i = 0; i < 10; i += 1) {
        const filePath = path.join(batchDir, `batch-dup-${String(i + 1).padStart(2, '0')}.txt`)
        await writeFile(filePath, `第一章 批量样书${i + 1}\n\n这是第 ${i + 1} 本唯一批量测试书籍正文。\n`, 'utf8')
        candidates.push({ filePath, allowedRoot: batchDir })
      }

      const service = new BookImportService(userData, context.library)

      // 第一轮：批量导入，完成 16 个后触发中断取消
      const abortController = new AbortController()
      let seen = 0
      const firstRun = await importCandidates(service, candidates, {
        jobs: context.importJobs,
        signal: abortController.signal,
        onResult: () => {
          seen += 1
          if (seen === 16) abortController.abort()
        },
      })

      const firstSucceeded = firstRun.filter(item => item.ok).length
      const firstCancelled = firstRun.filter(item => !item.ok && item.error.code === 'CANCELLED').length
      expect(firstSucceeded, JSON.stringify(firstRun.slice(0, 3))).toBeGreaterThanOrEqual(15)
      expect(firstSucceeded).toBeLessThan(50)
      expect(firstCancelled).toBeGreaterThan(0)

      // 注入一处模拟异常崩溃遗留的未提交 .tmp 工作区与悬挂 running 导入任务，验证启动恢复
      const orphanId = randomUUID()
      const orphanWs = await ImportWorkspace.create(userData, orphanId, 'sqlite')
      await writeFile(path.join(orphanWs.temporaryDirectory, 'content.txt'), '残缺半导入文件', 'utf8')
      const stuckJob = context.importJobs.create([{ filePath: path.join(batchDir, 'batch-book-01.txt'), allowedRoot: batchDir }])
      context.importJobs.start(stuckJob.id, stuckJob.items[0]!)

      const recovered = await recoverImports(userData, context.library)
      expect(recovered).toEqual({ recovered: 0, cleaned: 1 })
      context.importJobs.recover()

      // 核对悬挂任务全部收敛且无残留 .tmp 目录
      const activeJobs = connection.run(db =>
        db.prepare("SELECT count(*) AS c FROM import_jobs WHERE state IN ('queued', 'running')").get() as { c: number },
      )
      expect(Number(activeJobs.c)).toBe(0)
      const bookDirs = await readdir(path.join(userData, 'books'))
      expect(bookDirs.some(name => name.endsWith('.tmp'))).toBe(false)

      // 第二轮：重新导入全部 60 个文件（含已导入、被取消和重复副本）
      const secondRun = await importCandidates(service, candidates, { jobs: context.importJobs })
      const secondSucceeded = secondRun.filter(item => item.ok).length
      const secondDuplicates = secondRun.filter(item => !item.ok && item.error.code === 'DUPLICATE_BOOK').length
      const secondFailed = secondRun.filter(item => !item.ok && item.error.code !== 'DUPLICATE_BOOK').length

      expect(secondFailed).toBe(0)
      expect(firstSucceeded + secondSucceeded).toBe(50)
      expect(secondDuplicates).toBe(60 - secondSucceeded)

      // 核对最终书库：精确 1,050 本活跃书、10 本回收站、零重复哈希、完整性 OK
      const stats = connection.run(db => ({
        active: Number((db.prepare('SELECT count(*) AS c FROM books WHERE deleted_at IS NULL').get() as { c: number }).c),
        deleted: Number((db.prepare('SELECT count(*) AS c FROM books WHERE deleted_at IS NOT NULL').get() as { c: number }).c),
        distinctHashes: Number((db.prepare('SELECT count(DISTINCT content_hash) AS c FROM books').get() as { c: number }).c),
        totalRows: Number((db.prepare('SELECT count(*) AS c FROM books').get() as { c: number }).c),
      }))
      expect(stats).toEqual({
        active: 1_050,
        deleted: 10,
        distinctHashes: 1_060,
        totalRows: 1_060,
      })
      expect(connection.run(db => db.prepare('PRAGMA integrity_check').all())).toEqual([{ integrity_check: 'ok' }])
    } finally {
      context.close()
    }
  })
})

describe('Q24-03 千本与万本模拟书库分类筛选数量、排序与游标分页核对', () => {
  it.each([
    { label: '千本书库', activeCount: 1_000, deletedCount: 25 },
    { label: '万本书库', activeCount: 10_000, deletedCount: 50 },
  ])('$label 书架/回收站/标签游标分页零重复零遗漏，各状态与标签组合筛选数量与真值严格一致', async ({ activeCount, deletedCount }) => {
    const root = await mkdtemp(path.join(tmpdir(), 'congread-q24-filter-'))
    workspaces.push(root)
    const connection = new DatabaseConnection(path.join(root, 'library.sqlite'))
    connection.open()
    const context = createSqliteRepositoryContext(connection)
    try {
      const plan = generateSimulatedLibrary({ seed: DEFAULT_LARGE_LIBRARY_SEED, activeCount, deletedCount })
      seedLargeLibraryDatabase(connection, plan)

      // 1. 完整遍历 shelfPage 游标分页（pageSize=100）
      const pageStarted = performance.now()
      const shelfBooks: ShelfBook[] = []
      const seenIds = new Set<string>()
      let cursor: string | null = null
      let pageCount = 0
      do {
        const page = context.libraryOrganization.shelfPage({ cursor, pageSize: 100 })
        pageCount += 1
        for (const item of page.items) {
          if (shelfBooks.length > 0) expect(item.id > shelfBooks.at(-1)!.id).toBe(true)
          expect(seenIds.has(item.id)).toBe(false)
          seenIds.add(item.id)
          shelfBooks.push(item)
        }
        cursor = page.nextCursor
      } while (cursor !== null)
      const shelfPaginationMs = Math.round((performance.now() - pageStarted) * 100) / 100

      expect(shelfBooks).toHaveLength(activeCount)
      expect(pageCount).toBe(Math.ceil(activeCount / 100))
      expect(shelfPaginationMs).toBeLessThan(3_000)

      // 2. 完整遍历 trashPage 游标分页（pageSize=20），核对回收站零串入且倒序稳定
      const trashed: TrashBook[] = []
      let trashCursor: string | null = null
      do {
        const page = context.libraryOrganization.trashPage({ cursor: trashCursor, pageSize: 20 })
        for (const item of page.items) {
          expect(seenIds.has(item.id)).toBe(false)
          if (trashed.length > 0) {
            const prev = trashed.at(-1)!
            expect(prev.deletedAt > item.deletedAt || (prev.deletedAt === item.deletedAt && prev.id > item.id)).toBe(true)
          }
          trashed.push(item)
        }
        trashCursor = page.nextCursor
      } while (trashCursor !== null)
      expect(trashed).toHaveLength(deletedCount)

      // 3. 核对 tagPage 完整返回全部标签
      const tagPage = context.libraryOrganization.tagPage({ cursor: null, pageSize: 100 })
      expect(tagPage.items).toHaveLength(plan.tags.length)
      expect(tagPage.nextCursor).toBeNull()

      // 4. 按阅读状态、无标签、单标签、双标签交集、状态+标签组合逐项核对数量
      for (const status of ['unread', 'reading', 'finished'] as const) {
        const filtered = queryShelf(shelfBooks, { statuses: [status], tags: [], sort: 'lastReadAt', direction: 'desc' })
        expect(filtered).toHaveLength(plan.truth.byStatus[status])
      }
      const multiStatus = queryShelf(shelfBooks, { statuses: ['unread', 'reading'], tags: [], sort: 'importedAt', direction: 'asc' })
      expect(multiStatus).toHaveLength(plan.truth.byStatus.unread + plan.truth.byStatus.reading)

      const untagged = queryShelf(shelfBooks, { statuses: [], tags: 'untagged', sort: 'title', direction: 'asc' })
      expect(untagged).toHaveLength(plan.truth.untaggedActiveCount)

      for (const tag of plan.tags) {
        const tagged = queryShelf(shelfBooks, { statuses: [], tags: [tag.id], sort: 'percentage', direction: 'desc' })
        expect(tagged).toHaveLength(plan.truth.byTag.get(tag.id)!)
      }

      const [tagA, tagB] = [plan.tags[0]!.id, plan.tags[1]!.id]
      const expectedIntersection = plan.books.filter(
        b => b.deletedAt === null && b.tagIds.includes(tagA) && b.tagIds.includes(tagB),
      ).length
      const intersected = queryShelf(shelfBooks, { statuses: [], tags: [tagA, tagB], sort: 'lastReadAt', direction: 'desc' })
      expect(intersected).toHaveLength(expectedIntersection)

      const expectedReadingTagA = plan.books.filter(
        b => b.deletedAt === null && b.status === 'reading' && b.tagIds.includes(tagA),
      ).length
      const readingTagA = queryShelf(shelfBooks, { statuses: ['reading'], tags: [tagA], sort: 'author', direction: 'asc' })
      expect(readingTagA).toHaveLength(expectedReadingTagA)

      // 5. 核对排序单调性（percentage 降序 & importedAt 升序）与耗时
      const sortStarted = performance.now()
      const byPctDesc = queryShelf(shelfBooks, { statuses: [], tags: [], sort: 'percentage', direction: 'desc' })
      const byRecentDesc = queryShelf(shelfBooks, { statuses: [], tags: [], sort: 'lastReadAt', direction: 'desc' })
      const sortElapsedMs = Math.round((performance.now() - sortStarted) * 100) / 100
      for (let i = 1; i < byPctDesc.length; i += 1) {
        expect(byPctDesc[i - 1]!.percentage).toBeGreaterThanOrEqual(byPctDesc[i]!.percentage)
      }
      for (let i = 1; i < byRecentDesc.length; i += 1) {
        const prevTs = Date.parse(byRecentDesc[i - 1]!.lastReadAt ?? byRecentDesc[i - 1]!.importedAt)
        const currTs = Date.parse(byRecentDesc[i]!.lastReadAt ?? byRecentDesc[i]!.importedAt)
        expect(prevTs).toBeGreaterThanOrEqual(currTs)
      }
      expect(sortElapsedMs).toBeLessThan(2_000)
    } finally {
      context.close()
    }
  })
})

it('临时索引关闭后可独立重开，保留同步默认值且拒绝覆盖已有文件', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'congread-cache-fixture-'))
  workspaces.push(root)
  const filename = path.join(root, 'sample.sqlite')
  const book = { id: randomUUID(), contentHash: 'a'.repeat(64) }
  const docs = chunkTxtDocument({
    id: 'body', bookId: book.id, text: '青山依旧', locator: { schemaVersion: 1, format: 'txt', offset: 0 },
  }, book.contentHash)
  seedSearchCache(filename, book, docs)
  expect(() => seedSearchCache(filename, book, docs)).toThrow(expect.objectContaining({ code: 'EEXIST' }))
  expect(await readdir(root)).toEqual(['sample.sqlite'])
  const conn = new DatabaseConnection(filename, 1000, 'DELETE').open()
  try {
    expect(conn.database.prepare('PRAGMA synchronous').get()?.synchronous).toBe(2)
    const index = new SearchRepository(conn, { readOnly: true })
    expect(index.getStatus(book)).toMatchObject({ state: 'ready', indexedContentHash: book.contentHash })
  } finally {
    conn.close()
  }
})

describe('Q24-04 千本模拟书库全库检索耗时采集与命中集合精确比对', () => {
  it('在千本真实 FTS5 索引书库上采集多轮检索耗时并逐书逐字段比对命中集合、筛选与分页', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'congread-q24-search-'))
    workspaces.push(root)
    const cacheDir = path.join(root, 'search-cache')
    await mkdir(cacheDir, { recursive: true })

    const plan = generateSimulatedLibrary({ seed: DEFAULT_LARGE_LIBRARY_SEED, activeCount: 1_000, deletedCount: 25 })
    const entries: LibraryQueryEntry[] = []

    // 为全部 1,000 本活跃书籍构建真实 SQLite FTS5 搜索缓存
    const buildStarted = performance.now()
    for (const book of plan.books) {
      if (book.deletedAt !== null) continue
      const filename = path.join(cacheDir, `${book.id}.sqlite`)
      const facts = {
        id: book.id,
        contentHash: book.contentHash,
        format: book.format,
        status: book.status,
        deletedAt: null,
        tagIds: book.tagIds,
      } as const
      const docs = book.locator.format === 'txt'
        ? chunkTxtDocument(
            { id: 'body', bookId: book.id, text: book.bodyText, locator: { schemaVersion: 1, format: 'txt', offset: 0 } },
            book.contentHash,
          )
        : book.locator.format === 'epub'
          ? [{
              schemaVersion: 1 as const,
              indexVersion: 1 as const,
              id: `title:${book.id}`,
              bookId: book.id,
              contentHash: book.contentHash,
              sourceId: 'title',
              field: 'title' as const,
              format: 'epub' as const,
              locator: book.locator,
              chunkIndex: 0,
              sourceOffset: 0,
              ownedLength: book.title.length,
              text: book.title,
            }]
          : [{
              schemaVersion: 1 as const,
              indexVersion: 1 as const,
              id: `title:${book.id}`,
              bookId: book.id,
              contentHash: book.contentHash,
              sourceId: 'title',
              field: 'title' as const,
              format: 'pdf' as const,
              locator: book.locator,
              chunkIndex: 0,
              sourceOffset: 0,
              ownedLength: book.title.length,
              text: book.title,
            }]
      seedSearchCache(filename, facts, docs)
      entries.push({ filename, dev: '1', ino: book.id, book: facts })
    }
    const buildMs = Math.round((performance.now() - buildStarted) * 100) / 100
    expect(entries).toHaveLength(1_000)

    const baseCoverage = { pendingBooks: 0, failedBooks: 0, unsupportedBooks: 0 }
    const generation = libraryGeneration(entries, baseCoverage)
    const timings: Record<string, number[]> = {}

    // 1. 对 3 组哨兵关键词各跑 3 轮，核对命中书 ID 集合与地面真值 100% 一致
    for (const [keyword, expectedBookIds] of plan.truth.sentinelBooks.entries()) {
      expect(expectedBookIds.length).toBeGreaterThan(0)
      const samples: number[] = []
      for (let round = 0; round < 3; round += 1) {
        const query = parseSearchQuery({
          schemaVersion: 1,
          scope: { kind: 'library' },
          keyword,
          pageSize: 50,
          filters: { fields: ['body'], formats: ['txt'], includeDeleted: false },
        })!
        const started = performance.now()
        const page = queryCachedLibrary(entries, query, baseCoverage, generation, () => undefined)
        samples.push(Math.round((performance.now() - started) * 100) / 100)

        expect(page.state).toBe('ready')
        expect(page.total).toBe(expectedBookIds.length)
        expect(page.items.map(hit => hit.bookId)).toEqual([...expectedBookIds].sort())
        expect(page.groups?.byBook.map(g => g.bookId).sort()).toEqual([...expectedBookIds].sort())
        expect(page.groups?.byField).toEqual([{ field: 'body', count: expectedBookIds.length }])
      }
      timings[keyword] = samples
    }

    // 2. 验证带状态 + 标签组合筛选的命中集合与地面真值完全一致，并验证游标分页遍历零遗漏
    const tag0 = plan.tags[0]!.id
    const expectedFiltered = plan.books
      .filter(b => b.deletedAt === null && b.format === 'txt' && b.status === 'reading' && b.tagIds.includes(tag0))
      .map(b => b.id)
      .sort()
    const collected: SearchHit[] = []
    let cursor: string | null = null
    const pagedStarted = performance.now()
    do {
      const query = parseSearchQuery({
        schemaVersion: 1,
        scope: { kind: 'library' },
        keyword: '模拟正文',
        pageSize: 10,
        cursor,
        filters: { fields: ['body'], formats: ['txt'], statuses: ['reading'], tagIds: [tag0], includeDeleted: false },
      })!
      const page = queryCachedLibrary(entries, query, baseCoverage, generation, () => undefined)
      expect(page.state).toBe('ready')
      collected.push(...page.items)
      cursor = page.nextCursor
    } while (cursor !== null)
    const filteredPagedMs = Math.round((performance.now() - pagedStarted) * 100) / 100

    const expectedWithRegularBody = plan.books
      .filter(b => b.deletedAt === null && b.format === 'txt' && b.status === 'reading' && b.tagIds.includes(tag0) && b.bodyText.includes('模拟正文'))
      .map(b => b.id)
      .sort()
    expect(expectedFiltered.length).toBeGreaterThan(0)
    expect(collected.map(hit => hit.bookId)).toEqual(expectedWithRegularBody)

    console.log(JSON.stringify({ scale: 1_000, buildMs, timings, filteredPagedMs, filteredHits: collected.length }))
  // Includes building 1,000 separate on-disk FTS databases on the shared
  // Windows runner. Match the library-search-scale suite's job budget.
  }, process.env.GITHUB_ACTIONS === 'true' ? 360_000 : 60_000)
})
