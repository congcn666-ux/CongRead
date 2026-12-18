// @vitest-environment node
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTestDatabase } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { SqliteAnnotationsRepository } from '../../src/main/db/annotations-repository'
import { BookmarkConflict } from '../../src/main/services/bookmark-excerpt'
import { analyzeTxtChapters } from '../../src/main/services/chapters/outline'
import { AppError } from '../../src/main/services/errors'
import { createTxtLocator } from '../../src/shared/locator'
import type { AnnotationCreateRequest, AnnotationKind } from '../../src/shared/ipc'
import { MAX_PAGE_SIZE } from '../../src/shared/validation'
import type { Book } from '../../src/shared/models'

const now = '2026-12-07T03:00:00.000Z'
const body = '序言😀\n\n第一卷 起点\n\n第一章 初见\n正文😀\n\n第二章 后续\n尾声'
const hash = (s: string) => createHash('sha256').update(s).digest('hex')
const databases: ReturnType<typeof createTestDatabase>[] = []
afterEach(() => { for (const db of databases.splice(0)) db.dispose() })

async function setup(text = body) {
  const database = createTestDatabase()
  databases.push(database)
  const context = createSqliteRepositoryContext(database.connection, () => now)
  const book: Book = { id: randomUUID(), title: '书签', originalFileName: '书签.txt', originalPath: 'Z:\\never-open.txt',
    sourceEncoding: 'utf-8', contentHash: hash(text), contentLength: text.length, importedAt: now, lastReadAt: null,
    progress: { anchorOffset: 0, percentage: 0, updatedAt: null } }
  await context.library.add(book)
  const directory = path.join(database.directory, 'books', book.id)
  await mkdir(directory, { recursive: true })
  const filename = path.join(directory, 'content.txt')
  await writeFile(filename, text)
  const create = (offset: number, overrides: Partial<AnnotationCreateRequest> = {}, assertActive = () => {}) =>
    context.annotations.create(database.directory, { bookId: book.id, kind: 'bookmark', start: createTxtLocator(offset, offset),
      end: null, quote: '来自界面的伪造摘要', note: null, contentHash: book.contentHash, ...overrides }, assertActive)
  const analyze = () => context.chapters.replace({ bookId: book.id, contentHash: book.contentHash, generation: randomUUID(),
    expectedGeneration: null, outline: analyzeTxtChapters(text) })
  const count = () => database.connection.database.prepare('SELECT count(*) AS n FROM annotations').get()?.n
  const list = (pageSize: number, cursor: string | null = null, bookId = book.id) => context.annotations.list({ bookId, cursor, pageSize })
  const insert = (id: string, offset: number, createdAt = now, bookId = book.id, kind: AnnotationKind = 'bookmark') => {
    const locator = JSON.stringify(createTxtLocator(offset, text.length))
    database.connection.database.prepare(`INSERT INTO annotations
      (id, book_id, kind, locator_schema_version, locator_format, start_locator_json, end_locator_json, created_at, updated_at)
      VALUES (?, ?, ?, 1, 'txt', ?, ?, ?, ?)`).run(id, bookId, kind, locator, kind === 'bookmark' ? null : locator, createdAt, createdAt)
  }
  return { database, context, book, directory, filename, create, analyze, count, list, insert }
}

describe('TXT 书签创建', () => {
  it('绑定同一本书的可见最深章节和正文 Locator，数据库重开后字段完整', async () => {
    const f = await setup()
    f.analyze()
    const pos = body.indexOf('正文')
    const start = createTxtLocator(pos, body.length, { exact: '正文', prefix: '初见\n', suffix: '😀' })
    const record = await f.create(pos, { start })
    const chapter = f.context.chapters.getVisibleOutline(f.book.id).items.find((item) => item.title.includes('初见'))!
    expect(record).toEqual({ id: expect.any(String), bookId: f.book.id, kind: 'bookmark',
      start, end: null, note: null, quote: body.slice(pos), chapterId: chapter.id, chapterTitle: chapter.title,
      createdAt: now, updatedAt: now })
    f.database.connection.close()
    f.database.connection.open()
    expect(f.database.connection.database.prepare('SELECT * FROM annotations WHERE id = ?').get(record.id)).toEqual({
      id: record.id, book_id: f.book.id, kind: 'bookmark', chapter_id: chapter.id, chapter_title: chapter.title,
      locator_schema_version: 1, locator_format: 'txt', start_locator_json: JSON.stringify(start), end_locator_json: null,
      note: null, quote: body.slice(pos), orphaned: 0, created_at: now, updated_at: now })
    await expect(f.create(pos)).resolves.toEqual(record)
    expect(f.count()).toBe(1)
  })

  it('并发重复创建只保存一条，后续请求保留第一次的 Locator、章节快照和时间', async () => {
    const f = await setup()
    f.analyze()
    const pos = body.indexOf('正文')
    const start = createTxtLocator(pos, body.length, { exact: '正文', suffix: '😀' })
    const [first, second] = await Promise.all([f.create(pos, { start }), f.create(pos, { quote: null })])
    expect(second).toEqual(first)
    expect(first.chapterId).not.toBeNull()
    f.database.connection.database.prepare('UPDATE chapters SET hidden = 1 WHERE id = ?').run(first.chapterId!)
    const later = new SqliteAnnotationsRepository(f.database.connection, () => '2026-12-07T04:00:00.000Z')
    await expect(later.create(f.database.directory, { bookId: f.book.id, kind: 'bookmark',
      start: createTxtLocator(pos, body.length, { exact: '正文😀' }), end: null, quote: null, note: null }, () => {}))
      .resolves.toEqual(first)
    expect(f.count()).toBe(1)
  })

  it('已有书签的过期、伪造定位、已撤销和已删除请求仍被拒绝', async () => {
    const f = await setup()
    const bookmark = await f.create(0)
    await expect(f.create(0, { contentHash: hash('旧正文') })).rejects.toBeInstanceOf(BookmarkConflict)
    await expect(f.create(0, { start: createTxtLocator(0, body.length, { exact: '伪造定位' }) })).rejects.toBeInstanceOf(BookmarkConflict)

    const connection = f.database.connection
    const transaction = connection.transaction.bind(connection)
    let revoked = false
    vi.spyOn(connection, 'transaction').mockImplementationOnce((operation) => {
      revoked = true
      return transaction(operation)
    })
    await expect(f.create(0, {}, () => {
      if (revoked) throw new AppError('CANCELLED', '已撤销窗口权限。')
    })).rejects.toMatchObject({ code: 'CANCELLED' })
    await writeFile(f.filename, body.replace('序言', '前言'))
    await expect(f.create(0)).rejects.toBeInstanceOf(BookmarkConflict)
    await writeFile(f.filename, body)
    connection.database.prepare('UPDATE books SET deleted_at = ? WHERE id = ?').run(now, f.book.id)
    await expect(f.create(0)).rejects.toMatchObject({ code: 'BOOK_NOT_FOUND' })
    expect(connection.database.prepare('SELECT id, updated_at FROM annotations').all())
      .toEqual([{ id: bookmark.id, updated_at: bookmark.updatedAt }])
  })

  it.each([
    ['start_locator_json', '{"schemaVersion":1,"format":"txt","offset":0,"unexpected":true}'],
    ['end_locator_json', '{"schemaVersion":1,"format":"txt","offset":0}'],
    ['note', '意外的备注'],
    ['quote', '过'.repeat(1001)],
    ['updated_at', '2026-13-07T03:00:00.000Z'],
  ])('冲突行的 %s 无效时拒绝返回且不改写', async (field, invalid) => {
    const f = await setup()
    const bookmark = await f.create(0)
    const db = f.database.connection.database
    db.prepare(`UPDATE annotations SET ${field} = ? WHERE id = ?`).run(invalid, bookmark.id)
    const before = db.prepare('SELECT * FROM annotations').all()
    await expect(f.create(0)).rejects.toMatchObject({ code: 'STORAGE_FAILED', reason: 'CORRUPT' })
    expect(db.prepare('SELECT * FROM annotations').all()).toEqual(before)
  })

  it('已有孤立书签时报告冲突，并保留已有记录', async () => {
    const f = await setup()
    const bookmark = await f.create(0)
    const db = f.database.connection.database
    db.prepare('UPDATE annotations SET orphaned = 1 WHERE id = ?').run(bookmark.id)
    await expect(f.create(0)).rejects.toBeInstanceOf(BookmarkConflict)
    expect(db.prepare('SELECT id, orphaned, updated_at FROM annotations').all())
      .toEqual([{ id: bookmark.id, orphaned: 1, updated_at: bookmark.updatedAt }])
  })

  it('EOF 归入末章节，子章节隐藏时回退到可见父章节，过期目录不引用旧章节', async () => {
    const f = await setup()
    f.analyze()
    const items = f.context.chapters.getVisibleOutline(f.book.id).items
    expect(await f.create(body.length)).toMatchObject({ chapterId: items.at(-1)!.id, quote: body, start: { offset: body.length } })
    const db = f.database.connection.database
    db.prepare('UPDATE chapters SET hidden = 1 WHERE id = ?').run(items[1].id)
    expect(await f.create(body.indexOf('正文'))).toMatchObject({ chapterId: items[0].id, chapterTitle: items[0].title })
    db.prepare('UPDATE chapter_analyses SET content_hash = ? WHERE book_id = ?').run(hash('旧版本'), f.book.id)
    expect(await f.create(body.indexOf('尾声'))).toMatchObject({ chapterId: null, chapterTitle: null })
  })

  it('保持 UTF-16 偏移，摘要跨字节读取块并在两端保留完整 emoji', async () => {
    const text = 'a'.repeat(65_535) + '😀' + 'x'.repeat(117) + '🚀' + 'b'.repeat(200)
    const f = await setup(text)
    const result = await f.create(65_536)
    expect(result).toMatchObject({ start: { offset: 65_536 }, quote: '😀' + 'x'.repeat(117), chapterTitle: null, chapterId: null })
    expect(await f.create(text.length)).toMatchObject({ quote: 'b'.repeat(120) })
    await expect(f.create(0, { start: createTxtLocator(0, text.length, { exact: '伪造' }) })).rejects.toBeInstanceOf(BookmarkConflict)
  })

  it('请求过期、越界或 canonical 字节不符时无部分写入', async () => {
    const f = await setup()
    await expect(f.create(0, { contentHash: hash('另一本') })).rejects.toBeInstanceOf(BookmarkConflict)
    await expect(f.create(body.length + 1)).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    await expect(f.create(0, { bookId: randomUUID() })).rejects.toMatchObject({ code: 'BOOK_NOT_FOUND' })
    await writeFile(f.filename, body.replace('正文', '替换'))
    await expect(f.create(0)).rejects.toBeInstanceOf(BookmarkConflict)
    await writeFile(f.filename, Buffer.from([0xff]))
    await expect(f.create(0)).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    expect(f.count()).toBe(0)
  })

  it('同书同位置约束独立于其他书，写入前拒绝不符合响应契约的时间', async () => {
    const f = await setup()
    f.analyze()
    const other = { ...f.book, id: randomUUID(), contentHash: hash('另外一本'), contentLength: '另外一本'.length }
    await f.context.library.add(other)
    const otherDirectory = path.join(f.database.directory, 'books', other.id)
    await mkdir(otherDirectory)
    await writeFile(path.join(otherDirectory, 'content.txt'), '另外一本')
    const record = await f.create(2, { bookId: other.id, contentHash: other.contentHash })
    expect(record).toMatchObject({ bookId: other.id, chapterId: null, chapterTitle: null, quote: '一本' })
    const invalidClock = new SqliteAnnotationsRepository(f.database.connection, () => '不是合法的时间')
    await expect(invalidClock.create(f.database.directory, { bookId: f.book.id, kind: 'bookmark',
      start: createTxtLocator(2, body.length), end: null, quote: null, note: null }, () => {})).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    expect(f.count()).toBe(1)
    await expect(f.create(2)).resolves.toMatchObject({ bookId: f.book.id })
    expect(f.count()).toBe(2)
  })

  it('事务锁内重新核对版本和删除状态，受控目录导入尚未结束时拒绝读取', async () => {
    const f = await setup(), db = f.database.connection.database
    await writeFile(path.join(f.directory, 'import.pending.json'), '{}')
    await expect(f.create(0)).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    const g = await setup(), connection = g.database.connection
    const transaction = connection.transaction.bind(connection)
    const changing = vi.spyOn(connection, 'transaction')
    changing.mockImplementationOnce((operation) => {
      connection.database.prepare('UPDATE books SET content_hash = ? WHERE id = ?').run(hash('变化'), g.book.id)
      return transaction(operation)
    })
    await expect(g.create(0)).rejects.toBeInstanceOf(BookmarkConflict)
    connection.database.prepare('UPDATE books SET content_hash = ? WHERE id = ?').run(g.book.contentHash, g.book.id)
    changing.mockImplementationOnce((operation) => {
      connection.database.prepare('UPDATE books SET deleted_at = ? WHERE id = ?').run(now, g.book.id)
      return transaction(operation)
    })
    await expect(g.create(0)).rejects.toMatchObject({ code: 'BOOK_NOT_FOUND' })
    expect(db.prepare('SELECT * FROM annotations').all()).toEqual([])
    expect(g.count()).toBe(0)
  })
})

describe('TXT 书签分页', () => {
  const before = '2026-12-07T02:00:00.000Z'
  const after = '2026-12-07T04:00:00.000Z'
  it('空页、整页、末页与页大小上下界，只返回当前书的书签', async () => {
    const f = await setup('a'.repeat(MAX_PAGE_SIZE + 2))
    const other = { ...f.book, id: randomUUID(), contentHash: hash('另一本'), contentLength: 3 }
    await f.context.library.add(other)
    f.insert('highlight', 0, after, f.book.id, 'highlight')
    f.insert('foreign', 0, after, other.id)
    await expect(f.list(1)).resolves.toEqual({ items: [], nextCursor: null })
    for (const size of [0, 1.5, MAX_PAGE_SIZE + 1]) {
      await expect(f.list(size)).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    }
    for (let offset = MAX_PAGE_SIZE - 1; offset >= 0; offset--) {
      f.insert(`mark-${String(offset).padStart(3, '0')}`, offset)
    }
    const exact = await f.list(MAX_PAGE_SIZE)
    expect(exact.items.map((item) => item.start)).toEqual(Array.from({ length: MAX_PAGE_SIZE }, (_, i) => createTxtLocator(i, f.book.contentLength)))
    expect(exact.nextCursor).toBeNull()
    f.insert('old', MAX_PAGE_SIZE, before)
    const full = await f.list(MAX_PAGE_SIZE)
    expect(full.items).toEqual(exact.items)
    expect(typeof full.nextCursor).toBe('string')
    expect(await f.list(1, full.nextCursor)).toMatchObject({ items: [{ id: 'old' }], nextCursor: null })
    expect(await f.list(1, null, other.id)).toMatchObject({ items: [{ id: 'foreign' }], nextCursor: null })
  })

  it('按时间降序和同时间标识升序续页，新增前序项或删除锚点时不重复或跳过旧项', async () => {
    const f = await setup()
    f.insert('same-c', 0)
    f.insert('same-a', 1)
    f.insert('older', 2, before)
    f.insert('newest', 3, after)
    const first = await f.list(2)
    expect(first.items.map((item) => item.id)).toEqual(['newest', 'same-a'])
    const anchor = first.nextCursor!
    expect(typeof anchor).toBe('string')

    const db = f.database.connection.database
    db.prepare('DELETE FROM annotations WHERE id = ?').run('same-a')
    f.insert('before-anchor', 4)
    f.insert('same-b', 5)
    f.insert('ahead-of-anchor', 6, after)

    const prepare = vi.spyOn(db, 'prepare')
    const second = await f.list(3, anchor)
    const selects = prepare.mock.calls.map(([sql]) => sql).filter((sql) => sql.includes('FROM annotations a'))
    prepare.mockRestore()
    expect(second.items.map((item) => item.id)).toEqual(['same-b', 'same-c', 'older'])
    expect(second.nextCursor).toBeNull()
    expect((await f.list(3)).items.map((item) => item.id)).toEqual(['ahead-of-anchor', 'newest', 'before-anchor'])

    // Both continuation ranges seek directly in the book/kind/order index.
    expect(selects).toHaveLength(2)
    const plans = selects.map((sql, index) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all(...(index === 0 ? [f.book.id, now, 'same-a', 4] : [f.book.id, now, 2]))
      .map((row) => row.detail).join('\n'))
    expect(plans[0]).toContain('annotations_book_kind_order_idx (book_id=? AND kind=? AND created_at=? AND id>?)')
    expect(plans[1]).toContain('annotations_book_kind_order_idx (book_id=? AND kind=? AND created_at<?)')
    expect(plans.join('\n')).not.toContain('TEMP B-TREE')
  })

  it('拒绝畸形、篡改、跨书、旧实例和旧正文版本游标', async () => {
    const f = await setup()
    const other = { ...f.book, id: randomUUID(), contentHash: hash('另一本'), contentLength: 3 }
    await f.context.library.add(other)
    f.insert('mark-1', 1)
    f.insert('mark-2', 2, before)
    const cursor = (await f.list(1)).nextCursor!
    expect(typeof cursor).toBe('string')
    for (const malformed of ['', ' ', 'x'.repeat(513), cursor.replace('bookmark.v1.', 'bookmark.v2.'), `${cursor}x`]) {
      await expect(f.list(1, malformed)).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    }
    await expect(f.list(1, cursor, other.id)).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    const reopened = new SqliteAnnotationsRepository(f.database.connection)
    await expect(reopened.list({ bookId: f.book.id, cursor, pageSize: 1 })).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    f.database.connection.database.prepare('UPDATE books SET content_hash = ? WHERE id = ?').run(hash('新版内容'), f.book.id)
    await expect(f.list(1, cursor)).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    await expect(f.list(1)).resolves.toMatchObject({ items: [{ id: 'mark-1' }] })
  })

  it('软删除期间隐藏，但恢复后保留记录、摘要和旧章节标题快照，彻底删除后不再有记录', async () => {
    const f = await setup()
    f.analyze()
    const saved = await f.create(body.indexOf('正文'))
    expect(saved.chapterId).not.toBeNull()
    await expect(f.list(1)).resolves.toEqual({ items: [saved], nextCursor: null })
    await f.context.books.softDelete(f.book.id)
    await expect(f.list(1)).rejects.toMatchObject({ code: 'BOOK_NOT_FOUND' })
    expect(f.count()).toBe(1)
    await f.context.books.restoreDeleted(f.book.id)
    const db = f.database.connection.database
    db.prepare('DELETE FROM chapter_analyses WHERE book_id = ?').run(f.book.id)
    db.prepare('DELETE FROM chapters WHERE book_id = ?').run(f.book.id)
    await expect(f.list(1)).resolves.toEqual({ items: [{ ...saved, chapterId: null }], nextCursor: null })
    await f.context.books.permanentlyDelete(f.book.id)
    await expect(f.list(1)).rejects.toMatchObject({ code: 'BOOK_NOT_FOUND' })
    expect(f.count()).toBe(0)

    const other = { ...f.book, id: randomUUID() }
    await f.context.library.add(other)
    db.prepare('DELETE FROM reading_progress WHERE book_id = ?').run(other.id)
    db.prepare("UPDATE books SET format = 'pdf' WHERE id = ?").run(other.id)
    await expect(f.list(1, null, other.id)).resolves.toEqual({ items: [], nextCursor: null })
  })

  it('标记不可定位的条目仍保留原 Locator、摘要与时间，读取不修改孤立标识', async () => {
    const f = await setup()
    const db = f.database.connection.database
    const flagged = await f.create(0)
    const outOfBounds = await f.create(body.length)
    db.prepare('UPDATE annotations SET orphaned = 1 WHERE id = ?').run(flagged.id)
    db.prepare('UPDATE books SET content_length = ? WHERE id = ?').run(body.length - 1, f.book.id)
    const page = await f.list(2)
    expect(page.items).toEqual(expect.arrayContaining([{ ...flagged, orphaned: true }, { ...outOfBounds, orphaned: true }]))
    expect(page.nextCursor).toBeNull()
    expect(db.prepare('SELECT orphaned FROM annotations WHERE id = ?').get(outOfBounds.id)).toEqual({ orphaned: 0 })
    await expect(f.create(0, { contentHash: hash('过期书籍版本') })).rejects.toBeInstanceOf(BookmarkConflict)
  })

  it('探针行损坏时整页报告错误而不静默略过，并正确释放读事务', async () => {
    const f = await setup()
    f.insert('valid', 0)
    f.insert('damaged', 1, before)
    const db = f.database.connection.database
    db.prepare('UPDATE annotations SET start_locator_json = ? WHERE id = ?')
      .run('{"schemaVersion":1,"format":"txt","offset":1,"unexpected":true}', 'damaged')
    await expect(f.list(1)).rejects.toMatchObject({ code: 'STORAGE_FAILED', reason: 'CORRUPT' })
    expect(db.isTransaction).toBe(false)
    expect(f.count()).toBe(2)
    db.prepare('DELETE FROM annotations WHERE id = ?').run('damaged')
    await expect(f.list(1)).resolves.toMatchObject({ items: [{ id: 'valid' }], nextCursor: null })
  })
})

describe('TXT 书签删除', () => {
  it('仅删除指定书签，重复、跨书、非书签、回收站和非 TXT 请求返回 false', async () => {
    const f = await setup()
    const db = f.database.connection.database
    const source = path.join(f.database.directory, '原文.txt')
    await writeFile(source, body, 'utf8')
    db.prepare('UPDATE books SET original_path = ? WHERE id = ?').run(source, f.book.id)
    f.analyze()
    const selected = await f.create(body.indexOf('正文'))
    f.insert('same-book', 1)
    f.insert('highlight', 2, now, f.book.id, 'highlight')

    const otherId = randomUUID()
    const pdfId = randomUUID()
    await f.context.library.add({ ...f.book, id: otherId, contentHash: hash('其他书籍') })
    await f.context.library.add({ ...f.book, id: pdfId, contentHash: hash('PDF 书籍') })
    f.insert('other-book', 1, now, otherId)
    await f.context.books.softDelete(otherId)
    db.prepare('DELETE FROM reading_progress WHERE book_id = ?').run(pdfId)
    db.prepare("UPDATE books SET format = 'pdf' WHERE id = ?").run(pdfId)
    db.prepare(`INSERT INTO annotations
      (id, book_id, kind, locator_schema_version, locator_format, start_locator_json, created_at, updated_at)
      VALUES (?, ?, 'bookmark', 1, 'pdf', ?, ?, ?)`)
      .run('pdf-bookmark', pdfId, '{"schemaVersion":1,"format":"pdf","pageIndex":0}', now, now)

    const annotationRows = () => db.prepare('SELECT * FROM annotations ORDER BY id').all()
    const bookState = () => ({
      books: db.prepare('SELECT * FROM books ORDER BY id').all(),
      progress: db.prepare('SELECT * FROM reading_progress ORDER BY book_id').all(),
      chapters: db.prepare('SELECT * FROM chapters ORDER BY id').all(),
      analyses: db.prepare('SELECT * FROM chapter_analyses ORDER BY book_id').all(),
    })
    const before = annotationRows()
    const state = bookState()
    const remove = (annotationId: string, bookId = f.book.id) => f.context.annotations.deleteBookmark({ bookId, annotationId })

    expect(remove('absent')).toBe(false)
    expect(remove(selected.id, randomUUID())).toBe(false)
    expect(remove('other-book')).toBe(false)
    expect(remove('highlight')).toBe(false)
    expect(remove('other-book', otherId)).toBe(false)
    expect(remove('pdf-bookmark')).toBe(false)
    expect(annotationRows()).toEqual(before)
    expect(remove(selected.id)).toBe(true)
    expect(remove(selected.id)).toBe(false)
    expect(annotationRows()).toEqual(before.filter((row) => row.id !== selected.id))
    expect(bookState()).toEqual(state)
    expect(await readFile(source, 'utf8')).toBe(body)
    expect(await readFile(f.filename, 'utf8')).toBe(body)

    f.database.connection.close()
    f.database.connection.open()
    expect(remove(selected.id)).toBe(false)
    expect(remove('pdf-bookmark', pdfId)).toBe(true)
    await f.context.books.restoreDeleted(otherId)
    expect(remove('other-book', otherId)).toBe(true)
  })

  it('正文文件缺失也可按 ID 删除已失效的书签', async () => {
    const f = await setup()
    const bookmark = await f.create(0)
    f.database.connection.database.prepare('UPDATE annotations SET orphaned = 1 WHERE id = ?').run(bookmark.id)
    await unlink(f.filename)
    expect(f.context.annotations.deleteBookmark({ bookId: f.book.id, annotationId: bookmark.id })).toBe(true)
    expect(f.count()).toBe(0)
  })
})
