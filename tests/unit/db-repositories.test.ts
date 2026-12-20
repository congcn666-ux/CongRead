// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest'
import { createTestDatabase, DatabaseConnection, StorageError } from '../../src/main/db/connection'
import {
  DEFAULT_READER_SETTINGS_RECORD,
  createSqliteRepositoryContext,
  type CreateStoredBookInput,
} from '../../src/main/db/repositories'
import { DEFAULT_SHELF_QUERY, queryShelf, type BookRecord } from '../../src/shared/domain'
import type { Locator } from '../../src/shared/locator'
import type { Book } from '../../src/shared/models'
import { DEFAULT_READER_SETTINGS } from '../../src/shared/models'
import { DEFAULT_READER_TYPOGRAPHY } from '../../src/shared/reader-typography'

const now = '2026-09-05T08:00:00.000Z'
const fixtures: ReturnType<typeof createTestDatabase>[] = []

afterEach(() => { for (const fixture of fixtures.splice(0)) fixture.dispose() })

function setup() {
  const fixture = createTestDatabase()
  fixtures.push(fixture)
  return { fixture, context: createSqliteRepositoryContext(fixture.connection, () => now) }
}

function legacyBook(overrides: Partial<Book> = {}): Book {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    title: '长夜',
    originalFileName: '长夜.txt',
    originalPath: 'C:\\Books\\长夜.txt',
    sourceEncoding: 'utf-8',
    contentHash: 'a'.repeat(64),
    contentLength: 10,
    importedAt: '2026-09-01T00:00:00.000Z',
    lastReadAt: null,
    progress: { anchorOffset: 0, percentage: 0, updatedAt: null },
    ...overrides,
  }
}

describe('书架阅读状态', () => {
  it.each([
    [0, null, 'unread'], [0, now, 'reading'], [2, null, 'reading'], [10, now, 'finished'],
  ] as const)('旧记录偏移 %s、最近阅读 %s 初始化为 %s', async (anchorOffset, lastReadAt, expected) => {
    const { context } = setup()
    const book = legacyBook({ lastReadAt, progress: { anchorOffset, percentage: anchorOffset * 10, updatedAt: lastReadAt } })
    await context.library.add(book)
    expect((await context.books.get(book.id)).book.status).toBe(expected)
  })

  it('切换三种状态只改变分类，保存进度和重启后仍沿用手动选择', async () => {
    const { context, fixture } = setup()
    const book = legacyBook()
    await context.library.add(book)
    const before = await context.books.get(book.id)
    for (const status of ['reading', 'finished', 'unread', 'finished'] as const) {
      expect(context.books.setStatus(book.id, status)).toBe(status)
      expect(await context.books.get(book.id)).toEqual({ ...before, book: { ...before.book, status } })
      expect((await context.library.getSearchSnapshot(book.id)).book.status).toBe(status)
    }
    await context.library.updateProgress(book.id, 3)
    context.close()
    const reopened = createSqliteRepositoryContext(fixture.connection.open())
    expect(await reopened.books.get(book.id)).toMatchObject({ book: { status: 'finished' }, progress: { percentage: 30 } })
  })

  it('拒绝无效值、不存在或已删除书籍，不改变原记录', async () => {
    const { context } = setup()
    const book = legacyBook()
    await context.library.add(book)
    expect(() => context.books.setStatus(book.id, 'read' as never)).toThrow(expect.objectContaining({ code: 'INVALID_REQUEST' }))
    expect(() => context.books.setStatus('missing', 'reading')).toThrow(expect.objectContaining({ code: 'BOOK_NOT_FOUND' }))
    await context.books.softDelete(book.id)
    expect(() => context.books.setStatus(book.id, 'reading')).toThrow(expect.objectContaining({ code: 'BOOK_NOT_FOUND' }))
    expect((await context.books.get(book.id, true)).book.status).toBe('unread')
  })
})

describe('多标签关联', () => {
  it('轻量书架按稳定游标分页，包含进度与标签，排除回收站、原路径和正文摘要', async () => {
    const { context } = setup()
    const a = legacyBook(), b = storedBook({ author: '张三', status: 'reading' })
    await context.library.add(a)
    await context.books.create(b)
    await context.library.updateProgress(b.book.id, 5)
    const tag = context.tags.create('文史')
    context.tags.setForBook(b.book.id, [tag.id])
    const first = context.books.shelfPage({ cursor: null, pageSize: 1 })
    expect(first.nextCursor).toBe(a.id)
    expect(first.items[0]).not.toHaveProperty('originalPath')
    expect(first.items[0]).not.toHaveProperty('contentHash')
    const second = context.books.shelfPage({ cursor: first.nextCursor, pageSize: 1 })
    expect(second.nextCursor).toBeNull()
    const results = queryShelf([...first.items, ...second.items], { ...DEFAULT_SHELF_QUERY, statuses: ['reading'], tags: [tag.id] })
    expect(results).toMatchObject([{ id: b.book.id, percentage: 50, author: '张三', tagIds: [tag.id] }])
    await context.books.softDelete(b.book.id)
    expect(context.books.shelfPage({ cursor: null, pageSize: 1 })).toEqual({ items: first.items, nextCursor: null })
    expect(() => context.books.shelfPage({ cursor: null, pageSize: 101 })).toThrow()
  })
  it('重复添加不重写关系，移除和删除共享标签只影响目标关系，重启后两本书均保留', async () => {
    const { context, fixture } = setup()
    const a = legacyBook(), b = storedBook()
    await context.library.add(a)
    await context.books.create(b)
    const tags = context.tags
    const first = tags.create('古典'), second = tags.create('文学')
    const ids = [first.id, second.id].sort()
    expect(tags.setForBook(a.id, [first.id, second.id, first.id])).toEqual(ids)
    tags.setForBook(b.book.id, [second.id])
    const changes = () => fixture.connection.database.prepare('SELECT total_changes() AS n').get()?.n
    const before = changes()
    expect(tags.setForBook(a.id, [second.id, first.id])).toEqual(ids)
    expect(changes()).toBe(before)
    expect(tags.setForBook(a.id, [first.id])).toEqual([first.id])
    expect((await context.library.getSearchSnapshot(b.book.id)).book.tagIds).toEqual([second.id])
    tags.setForBook(a.id, ids)
    tags.delete(second.id)
    context.close()
    const reopened = createSqliteRepositoryContext(fixture.connection.open())
    expect((await reopened.books.list())).toHaveLength(2)
    expect((await reopened.library.getSearchSnapshot(a.id)).book.tagIds).toEqual([first.id])
    expect((await reopened.library.getSearchSnapshot(b.book.id)).book.tagIds).toEqual([])
    expect(reopened.tags.setForBook(a.id, [])).toEqual([])
    expect(reopened.tags.list()).toEqual([first])
  })

  it('未找到标签、超过上限、插入中断和软删除均不覆盖旧集合', async () => {
    const { context, fixture } = setup()
    const { book } = await context.books.create(storedBook())
    const ids = Array.from({ length: 101 }, (_, i) => context.tags.create('分类' + i).id)
    const saved = context.tags.setForBook(book.id, ids.slice(0, 100))
    expect(() => context.tags.setForBook(book.id, ids)).toThrow(/100/)
    expect(() => context.tags.setForBook(book.id, ['missing'])).toThrow(/不存在/)
    fixture.connection.database.exec("CREATE TRIGGER stop_link BEFORE INSERT ON book_tags BEGIN SELECT RAISE(ABORT, 'fail'); END")
    expect(() => context.tags.setForBook(book.id, [ids[100]])).toThrow(expect.objectContaining({ code: 'STORAGE_FAILED' }))
    expect((await context.library.getSearchSnapshot(book.id)).book.tagIds).toEqual(saved)
    await context.books.softDelete(book.id)
    expect(() => context.tags.setForBook(book.id, [])).toThrow(expect.objectContaining({ code: 'BOOK_NOT_FOUND' }))
    expect((await context.library.getSearchSnapshot(book.id)).book.tagIds).toEqual(saved)
  })
})

describe('搜索事实摘要', () => {
  it('真实非 TXT/回收站书籍仍可读取摘要，不经过旧 TXT 模型转换', async () => {
    const { context } = setup(), input = storedBook({ format: 'pdf', deletedAt: now })
    await context.books.create({ ...input, progress: { locator: { schemaVersion: 1, format: 'pdf', pageIndex: 2 }, percentage: 0, updatedAt: null } })
    const snapshot = await context.library.getSearchSnapshot(input.book.id)
    expect(snapshot.book).toMatchObject({ id: input.book.id, format: 'pdf', deletedAt: now, status: 'unread', tagIds: [] })
    expect(snapshot.contentLength).toBe(input.contentLength)
    expect(JSON.stringify(snapshot)).not.toContain('originalPath')
    expect(Object.isFrozen(snapshot.book.tagIds)).toBe(true)
    await expect(context.library.getSearchSnapshot('missing')).rejects.toMatchObject({ code: 'BOOK_NOT_FOUND' })
  })

  it('标签超过受控摘要上限时明确失败，不截断事实并错误放行过滤', async () => {
    const { context, fixture } = setup(), input = storedBook()
    await context.books.create(input)
    for (let index = 0; index < 101; index++) {
      const id = `tag-${index}`
      fixture.connection.database.prepare('INSERT INTO tags VALUES (?,?,?,?)').run(id, id, now, now)
      fixture.connection.database.prepare('INSERT INTO book_tags VALUES (?,?,?)').run(input.book.id, id, now)
    }
    await expect(context.library.getSearchSnapshot(input.book.id)).rejects.toMatchObject({ code: 'STORAGE_FAILED', reason: 'CORRUPT' })
    expect(fixture.connection.database.prepare('SELECT count(*) AS n FROM book_tags').get()?.n).toBe(101)
  })
})

function storedBook(overrides: Partial<BookRecord> = {}): CreateStoredBookInput {
  const book: BookRecord = {
    id: '22222222-2222-4222-8222-222222222222',
    format: 'txt',
    title: '山海',
    author: null,
    description: null,
    contentHash: 'b'.repeat(64),
    sourceEncoding: 'utf-8',
    coverAssetId: null,
    status: 'unread',
    importedAt: '2026-09-02T00:00:00.000Z',
    lastReadAt: null,
    deletedAt: null,
    ...overrides,
  }
  return {
    book,
    importedTitle: book.title,
    importedAuthor: book.author,
    importedDescription: book.description,
    originalFileName: `${book.title}.txt`,
    originalPath: null,
    contentLength: 10,
    progress: { locator: { schemaVersion: 1, format: 'txt', offset: 0 }, percentage: 0, updatedAt: null },
  }
}

describe('书籍元数据', () => {
  it('编辑后重启保留覆盖值，恢复只采用导入时的书名、作者和简介', async () => {
    const { context, fixture } = setup()
    const input = storedBook({ author: '原作者', description: '原简介' })
    const id = input.book.id
    await context.books.create(input)
    const imported = { title: '山海', author: '原作者', description: '原简介' }
    const current = { title: '我的山海', author: null, description: '第一行\n第二行' }
    expect(context.books.setMetadata(id, current)).toEqual({ current, imported })
    context.close()
    const reopened = createSqliteRepositoryContext(fixture.connection.open())
    expect(reopened.books.metadata(id)).toEqual({ current, imported })
    expect(await reopened.books.get(id)).toEqual({ ...input, book: { ...input.book, ...current } })
    expect(reopened.books.setMetadata(id, null)).toEqual({ current: imported, imported })
    expect(await reopened.books.get(id)).toEqual(input)
  })

  it('旧 TXT 恢复空作者与简介，删除后不允许编辑或恢复', async () => {
    const { context } = setup()
    const book = legacyBook()
    await context.library.add(book)
    context.books.setMetadata(book.id, { title: '新书名', author: '作者', description: '内容' })
    expect(context.books.setMetadata(book.id, null).current).toEqual({ title: book.title, author: null, description: null })
    await context.books.softDelete(book.id)
    expect(() => context.books.setMetadata(book.id, null)).toThrow(expect.objectContaining({ code: 'BOOK_NOT_FOUND' }))
    expect(() => context.books.metadata(book.id)).toThrow(expect.objectContaining({ code: 'BOOK_NOT_FOUND' }))
  })
})

describe('SQLite Repository V2', () => {
  it('过期恢复和事务故障保留回收站状态，成功后仅通知一次', async () => {
    const { context, fixture } = setup()
    const { book } = await context.books.create(storedBook({ deletedAt: now }))
    const notified: string[] = []
    const restore = (deletedAt = now) => context.libraryOrganization.restoreBook(
      { bookId: book.id, deletedAt }, id => notified.push(id))
    expect(() => restore(book.importedAt)).toThrow(expect.objectContaining({ code: 'INVALID_REQUEST' }))
    fixture.connection.database.exec(`CREATE TRIGGER fail_restore AFTER UPDATE OF deleted_at ON books
      BEGIN SELECT RAISE(ABORT, 'restore failure'); END`)
    expect(() => restore()).toThrow()
    expect((await context.books.get(book.id, true)).book).toEqual(book)
    expect(notified).toEqual([])
    fixture.connection.database.exec('DROP TRIGGER fail_restore')
    expect(restore()).toEqual({ bookId: book.id, deletedAt: now })
    expect((await context.books.get(book.id)).book).toEqual({ ...book, deletedAt: null })
    expect(() => restore()).toThrow(expect.objectContaining({ code: 'BOOK_NOT_FOUND' }))
    expect(notified).toEqual([book.id])
  })

  it('同摘要在架书与回收站书冲突时均保留', async () => {
    const { context, fixture } = setup()
    const { book } = await context.books.create(storedBook({ deletedAt: now }))
    const active = legacyBook()
    await context.library.add(active)
    // 正式表的全局 UNIQUE 禁止重复摘要，仅在本连接的临时表模拟冲突。
    const db = fixture.connection.database
    db.exec('CREATE TEMP TABLE books AS SELECT * FROM main.books')
    db.prepare('UPDATE temp.books SET content_hash = ? WHERE id = ?').run(book.contentHash, active.id)
    await expect(context.books.restoreDeleted(book.id)).rejects.toMatchObject({ code: 'DUPLICATE_BOOK' })
    expect((await context.books.get(book.id, true)).book).toEqual(book)
    expect((await context.books.get(active.id)).book.title).toBe(active.title)
  })

  it('回收站只投影已删除书籍，删除时间相同时按 ID 倒序，恢复游标对应书籍后仍可续页', async () => {
    const { context } = setup()
    const page = (cursor: string | null = null) => context.books.trashPage({ cursor, pageSize: 1 })
    const active = legacyBook()
    await context.library.add(active)
    expect(page()).toEqual({ items: [], nextCursor: null })
    const older = await context.books.create(storedBook({ deletedAt: '2026-09-03T00:00:00.000Z' }))
    const add = (digit: string) => context.books.create(storedBook({
      id: digit.repeat(8) + '-3333-4333-8333-333333333333', contentHash: digit.repeat(64),
      deletedAt: now, author: '作者', description: '不应出现在列表中',
    }))
    const lower = await add('3'), higher = await add('4')
    expect(context.books.shelfPage({ cursor: null, pageSize: 10 }).items.map(item => item.id)).toEqual([active.id])
    const first = page()
    expect(first).toEqual({ items: [{ id: higher.book.id, title: '山海', author: '作者', deletedAt: now }],
      nextCursor: now + '|' + higher.book.id })
    await context.books.restoreDeleted(higher.book.id)
    const second = page(first.nextCursor)
    expect(second.items.map(item => item.id)).toEqual([lower.book.id])
    expect(page(second.nextCursor)).toEqual({ items: [{ id: older.book.id, title: '山海', author: null,
      deletedAt: older.book.deletedAt }], nextCursor: null })
    expect(() => page(active.id)).toThrow()
    expect(() => context.books.trashPage({ cursor: null, pageSize: 101 })).toThrow()
  })

  it('兼容旧书库 CRUD、排序、摘要查找和参数化文本', async () => {
    const { context, fixture } = setup()
    const injectionTitle = "标题'); DROP TABLE books;--"
    const first = legacyBook({ title: injectionTitle })
    const second = legacyBook({
      id: '33333333-3333-4333-8333-333333333333',
      title: '稍后导入',
      contentHash: 'c'.repeat(64),
      importedAt: '2026-09-03T00:00:00.000Z',
    })
    await context.library.add(first)
    await context.library.add(second)
    expect((await context.library.list()).map(({ id }) => id)).toEqual([second.id, first.id])
    expect((await context.library.get(first.id)).title).toBe(injectionTitle)
    expect((await context.library.findByHash(first.contentHash))?.id).toBe(first.id)
    expect(await context.library.findByHash("' OR 1=1 --")).toBeNull()
    expect(fixture.connection.database.prepare("SELECT count(*) AS count FROM sqlite_schema WHERE name = 'books'").get()).toEqual({ count: 1 })
    await expect(context.library.add({ ...second, id: '44444444-4444-4444-8444-444444444444' })).rejects.toMatchObject({ code: 'DUPLICATE_BOOK' })
    await expect(context.library.get('missing')).rejects.toMatchObject({ code: 'BOOK_NOT_FOUND' })

    const recentlyRead = { ...first, lastReadAt: '2026-09-02T00:00:00.000Z' }
    await context.books.update({ ...(await context.books.get(first.id, true)).book, lastReadAt: recentlyRead.lastReadAt })
    const newestUnread = legacyBook({
      id: '55555555-5555-4555-8555-555555555555', contentHash: 'd'.repeat(64),
      importedAt: '2026-09-04T00:00:00.000Z', title: '最新未读',
    })
    await context.library.add(newestUnread)
    expect((await context.library.list()).map(({ id }) => id)[0]).toBe(newestUnread.id)
  })

  it('V2 更新、软删除与恢复保留事实数据，旧 remove 仍物理删除且 restore 兼容', async () => {
    const { context, fixture } = setup()
    const created = await context.books.create(storedBook())
    const changed = await context.books.update({ ...created.book, title: "新标题', status='finished" })
    expect(changed.title).toBe("新标题', status='finished")
    expect(changed.status).toBe('unread')
    await expect(context.books.update({ ...changed, importedAt: 'not-a-timestamp-value' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' })

    expect((await context.books.softDelete(created.book.id)).deletedAt).toBe(now)
    expect(await context.books.list()).toEqual([])
    expect(await context.books.list(true)).toHaveLength(1)
    expect(fixture.connection.database.prepare('SELECT count(*) AS count FROM reading_progress').get()).toEqual({ count: 1 })
    expect((await context.books.restoreDeleted(created.book.id)).deletedAt).toBeNull()

    const old = legacyBook()
    await context.library.add(old)
    expect((await context.library.remove(old.id)).id).toBe(old.id)
    expect(fixture.connection.database.prepare('SELECT count(*) AS count FROM books WHERE id = ?').get(old.id)).toEqual({ count: 0 })
    await Promise.all([context.library.restore(old), context.library.restore(old)])
    expect((await context.library.get(old.id)).title).toBe(old.title)

    const sameHashDifferentId = { ...old, id: '66666666-6666-4666-8666-666666666666' }
    await expect(context.library.restore(sameHashDifferentId)).rejects.toMatchObject({ code: 'DUPLICATE_BOOK' })
  })

  it('旧进度 round+clamp，V2 严格拒绝越界及格式特有字段', async () => {
    const { context } = setup()
    const old = legacyBook()
    await context.library.add(old)
    expect((await context.library.updateProgress(old.id, 4.6)).progress.anchorOffset).toBe(5)
    const clamped = await context.library.updateProgress(old.id, 999)
    expect(clamped.progress).toMatchObject({ anchorOffset: 10, percentage: 100, updatedAt: now })
    expect(clamped.lastReadAt).toBe(now)

    const withQuote = await context.library.updateProgress(
      old.id,
      3,
      { schemaVersion: 1, format: 'txt', offset: 3, quote: { exact: '段落摘录' } },
    )
    expect(withQuote.progress.locator).toEqual({
      schemaVersion: 1,
      format: 'txt',
      offset: 3,
      quote: { exact: '段落摘录' },
    })
    expect((await context.library.get(old.id)).progress.locator).toEqual(withQuote.progress.locator)

    await expect(context.books.updateProgress(old.id, { schemaVersion: 1, format: 'txt', offset: 11 }, 100)).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    const invalidEpub = { schemaVersion: 1, format: 'epub', cfi: '/6/2', spineIndex: 0, pageIndex: 1 } as unknown as Locator
    await expect(context.books.updateProgress(old.id, invalidEpub, 10)).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
  })

  it('Q25-03 单书阅读偏好支持独立覆盖、合并更新、重置继承与删书级联清理', async () => {
    const { context, fixture } = setup()
    const bookA = legacyBook({ id: '11111111-1111-4111-8111-111111111111', contentHash: '1'.repeat(64) })
    const bookB = legacyBook({ id: '22222222-2222-4222-8222-222222222222', contentHash: '2'.repeat(64) })
    await context.library.add(bookA)
    await context.library.add(bookB)

    expect(await context.readerSettings.getBookPreferences(bookA.id)).toBeNull()
    expect(await context.readerSettings.updateBookPreferences(bookA.id, { fontFamily: '楷体', readingMode: 'paged' }))
      .toEqual({ fontFamily: '楷体', readingMode: 'paged' })
    expect(await context.readerSettings.updateBookPreferences(bookA.id, { fontSize: 26 }))
      .toEqual({ fontFamily: '楷体', readingMode: 'paged', fontSize: 26 })
    expect(await context.readerSettings.getBookPreferences(bookA.id))
      .toEqual({ fontFamily: '楷体', readingMode: 'paged', fontSize: 26 })
    // 不影响其他书
    expect(await context.readerSettings.getBookPreferences(bookB.id)).toBeNull()

    // 拒绝非法值与不存在的书
    await expect(context.readerSettings.updateBookPreferences(bookA.id, { fontSize: 99 }))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    await expect(context.readerSettings.updateBookPreferences('33333333-3333-4333-8333-333333333333', { fontSize: 22 }))
      .rejects.toMatchObject({ code: 'BOOK_NOT_FOUND' })

    // 重置单书后删除覆盖记录
    expect(await context.readerSettings.updateBookPreferences(bookA.id, null)).toBeNull()
    expect(await context.readerSettings.getBookPreferences(bookA.id)).toBeNull()
    expect(fixture.connection.database.prepare('SELECT count(*) AS c FROM book_preferences WHERE book_id = ?').get(bookA.id))
      .toEqual({ c: 0 })

    // 永久删除书籍时外键级联清理单书覆盖
    await context.readerSettings.updateBookPreferences(bookB.id, { fontFamily: '仿宋' })
    await context.library.remove(bookB.id)
    expect(fixture.connection.database.prepare('SELECT count(*) AS c FROM book_preferences WHERE book_id = ?').get(bookB.id))
      .toEqual({ c: 0 })
  })

  it('进度 upsert 与 last_read_at 同事务，写入故障完整回滚', async () => {
    const { context, fixture } = setup()
    const old = legacyBook()
    await context.library.add(old)
    fixture.connection.database.exec(`CREATE TRIGGER fail_progress BEFORE INSERT ON reading_progress
      BEGIN SELECT RAISE(ABORT, 'injected progress failure'); END`)
    await expect(context.library.updateProgress(old.id, 5)).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    expect(fixture.connection.database.prepare('SELECT last_read_at AS lastReadAt FROM books WHERE id = ?').get(old.id)).toEqual({ lastReadAt: null })
    expect(fixture.connection.database.prepare('SELECT locator_json AS locatorJson FROM reading_progress WHERE book_id = ?').get(old.id)).toEqual({
      locatorJson: JSON.stringify({ schemaVersion: 1, format: 'txt', offset: 0 }),
    })
  })

  it('新增书籍与初始进度同事务，故障不会留下半条书籍', async () => {
    const { context, fixture } = setup()
    fixture.connection.database.exec(`CREATE TRIGGER fail_initial_progress BEFORE INSERT ON reading_progress
      BEGIN SELECT RAISE(ABORT, 'injected initial progress failure'); END`)
    await expect(context.books.create(storedBook())).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    expect(fixture.connection.database.prepare('SELECT count(*) AS count FROM books').get()).toEqual({ count: 0 })
    const malformed = { ...storedBook(), progress: { ...storedBook().progress, extra: true } } as unknown as CreateStoredBookInput
    await expect(context.books.create(malformed)).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    await expect(context.books.create(storedBook({ title: '字'.repeat(1001) }))).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
  })

  it('缺失进度按旧默认返回，损坏行、未知 Locator 字段和越界 offset 被拒绝', async () => {
    const { context, fixture } = setup()
    const old = legacyBook()
    await context.library.add(old)
    fixture.connection.database.prepare('DELETE FROM reading_progress WHERE book_id = ?').run(old.id)
    expect((await context.library.get(old.id)).progress).toEqual({ anchorOffset: 0, percentage: 0, updatedAt: null })

    await context.library.updateProgress(old.id, 2)
    fixture.connection.database.exec('PRAGMA ignore_check_constraints = ON')
    fixture.connection.database.prepare('UPDATE reading_progress SET locator_json = ? WHERE book_id = ?').run(
      JSON.stringify({ schemaVersion: 1, format: 'txt', offset: 2, pageIndex: 1 }), old.id,
    )
    await expect(context.library.get(old.id)).rejects.toBeInstanceOf(StorageError)
    fixture.connection.database.prepare('UPDATE reading_progress SET locator_json = ?, percentage = 100 WHERE book_id = ?').run(
      JSON.stringify({ schemaVersion: 1, format: 'txt', offset: 99 }), old.id,
    )
    await expect(context.library.get(old.id)).rejects.toMatchObject({ reason: 'CORRUPT' })
    fixture.connection.database.prepare("UPDATE books SET status = 'invalid' WHERE id = ?").run(old.id)
    await expect(context.books.get(old.id)).rejects.toMatchObject({ reason: 'CORRUPT' })
    fixture.connection.database.exec('PRAGMA ignore_check_constraints = OFF')
  })

  it('设置提供默认值、兼容 clamp，并持久化完整 V2 记录', async () => {
    const { context, fixture } = setup()
    expect(await context.settings.get()).toEqual(DEFAULT_READER_SETTINGS)
    expect(await context.settings.update({ fontSize: 999 })).toEqual({ ...DEFAULT_READER_SETTINGS, fontSize: 34 })
    const record = await context.readerSettings.updateRecord({
      ...DEFAULT_READER_SETTINGS_RECORD,
      theme: 'dark',
      fontFamily: "Noto Sans', font_size=1 --",
      fontSize: 22,
      updatedAt: now,
    })
    expect(record).toMatchObject({ theme: 'dark', fontSize: 22, fontFamily: "Noto Sans', font_size=1 --" })
    expect(await context.settings.get()).toEqual({
      ...DEFAULT_READER_SETTINGS, fontSize: 22, themeMode: 'dark', fontFamily: "Noto Sans', font_size=1 --",
    })
    const unknownSetting = { ...record, unknown: true } as unknown as typeof record
    await expect(context.readerSettings.updateRecord(unknownSetting)).rejects.toMatchObject({ code: 'INVALID_REQUEST' })

    fixture.connection.database.exec('PRAGMA ignore_check_constraints = ON')
    fixture.connection.database.prepare("UPDATE reader_settings SET theme = 'unknown' WHERE id = 1").run()
    await expect(context.readerSettings.getRecord()).rejects.toMatchObject({ reason: 'CORRUPT' })
    fixture.connection.database.exec('PRAGMA ignore_check_constraints = OFF')
  })

  it('将旧护眼设置读为 sepia，分别更新主题与字号并保留其他排版字段', async () => {
    const { context, fixture } = setup()
    const database = fixture.connection.database
    database.prepare(`INSERT INTO reader_settings (id, schema_version, theme, font_family, font_size, reading_mode, updated_at)
      VALUES (1, 1, 'eye-care', 'Noto Serif', 26, 'paged', ?)`).run(now)
    const initial = { ...DEFAULT_READER_SETTINGS, fontSize: 26, fontFamily: 'Noto Serif', themeMode: 'sepia', readingMode: 'paged' } as const
    await expect(context.settings.get()).resolves.toEqual(initial)
    await expect(context.settings.update({ fontSize: 28 })).resolves.toEqual({ ...initial, fontSize: 28 })

    for (const themeMode of ['light', 'dark', 'system', 'sepia'] as const) {
      await expect(context.settings.update({ themeMode })).resolves.toEqual({ ...initial, fontSize: 28, themeMode })
      await expect(context.settings.get()).resolves.toEqual({ ...initial, fontSize: 28, themeMode })
    }
    expect(database.prepare('SELECT theme, font_family AS fontFamily, reading_mode AS readingMode FROM reader_settings').get())
      .toEqual({ theme: 'eye-care', fontFamily: 'Noto Serif', readingMode: 'paged' })
  })

  it('SQLite 默认排版与共享模型一致并校验写入边界', async () => {
    const { context, fixture } = setup()
    await expect(context.readerSettings.getRecord()).resolves.toMatchObject(DEFAULT_READER_TYPOGRAPHY)
    fixture.connection.database.prepare('INSERT INTO reader_settings (id, schema_version, updated_at) VALUES (1, 1, ?)').run(now)
    const stored = await context.readerSettings.getRecord()
    expect(stored).toMatchObject(DEFAULT_READER_TYPOGRAPHY)
    await expect(context.readerSettings.updateRecord({ ...stored, lineHeight: 3.1 }))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    await expect(context.readerSettings.getRecord()).resolves.toEqual(stored)
  })

  it('主题和排版共同写入失败时保留所有旧设置，重试可成功', async () => {
    const { context, fixture } = setup()
    const initial = { ...DEFAULT_READER_SETTINGS, fontFamily: '思源宋体', fontSize: 24, themeMode: 'dark' } as const
    await context.settings.update(initial)
    fixture.connection.database.exec(`CREATE TRIGGER fail_settings BEFORE UPDATE ON reader_settings
      BEGIN SELECT RAISE(ABORT, 'injected settings failure'); END`)
    const update = { fontSize: 28, themeMode: 'sepia', lineHeight: 2.4, contentWidth: 950 } as const
    await expect(context.settings.update(update)).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    await expect(context.settings.get()).resolves.toEqual(initial)
    fixture.connection.database.exec('DROP TRIGGER fail_settings')
    await expect(context.settings.update(update)).resolves.toEqual({ ...initial, ...update })
  })

  it('共享单连接并由上下文幂等关闭', async () => {
    const { context } = setup()
    await context.books.create(storedBook())
    await context.settings.update({ fontSize: 24 })
    expect(await context.library.list()).toHaveLength(1)
    expect(await context.readerSettings.getRecord()).toMatchObject({ fontSize: 24 })
    context.close()
    context.close()
    await expect(context.books.list()).rejects.toMatchObject({ reason: 'CLOSED' })
  })

  it('唯一摘要更新返回稳定重复错误，数据库锁错误保持 BUSY', async () => {
    const { context, fixture } = setup()
    const first = await context.books.create(storedBook())
    const secondInput = storedBook({ id: '77777777-7777-4777-8777-777777777777', contentHash: 'e'.repeat(64) })
    const second = await context.books.create(secondInput)
    await expect(context.books.update({ ...second.book, contentHash: first.book.contentHash })).rejects.toMatchObject({ code: 'DUPLICATE_BOOK' })

    const secondConnection = new DatabaseConnection(fixture.connection.filename, 0).open()
    const secondContext = createSqliteRepositoryContext(secondConnection, () => now)
    fixture.connection.database.exec('BEGIN IMMEDIATE')
    try {
      await expect(secondContext.library.add(legacyBook({ id: '88888888-8888-4888-8888-888888888888', contentHash: 'f'.repeat(64) }))).rejects.toMatchObject({ reason: 'BUSY' })
    } finally {
      fixture.connection.database.exec('ROLLBACK')
      secondContext.close()
    }
  })
})
