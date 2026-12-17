// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { createTestDatabase } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { BookImportService } from '../../src/main/services/book-import-service'
import { BookmarkConflict } from '../../src/main/services/bookmark-excerpt'
import { analyzeTxtChapters } from '../../src/main/services/chapters/outline'
import type { AnnotationCreateRequest, AnnotationRecord } from '../../src/shared/ipc'
import { createTxtLocator } from '../../src/shared/locator'

const text = '第一章 旅程\n晨光😀照进山谷。\n\n第二章 归途\n晚霞'
const now = '2026-12-17T01:00:00.000Z'
let database: ReturnType<typeof createTestDatabase>
beforeEach(() => { database = createTestDatabase() })
afterEach(() => database.dispose())

async function setup(body = text) {
  const { connection, directory } = database
  const db = createSqliteRepositoryContext(connection, () => now)
  const file = path.join(directory, '原书.txt')
  await writeFile(file, body)
  const book = await new BookImportService(directory, db.library).import(file)
  const bookId = book.id
  db.chapters.replace({ bookId, contentHash: book.contentHash, generation: randomUUID(), expectedGeneration: null,
    outline: analyzeTxtChapters(body) })
  const offset = body.indexOf('晨光')
  const input: AnnotationCreateRequest = { bookId, contentHash: book.contentHash, kind: 'highlight',
    start: createTxtLocator(offset, body.length), end: createTxtLocator(offset + 4, body.length), quote: '晨光😀', note: null }
  const create = (fields: Partial<AnnotationCreateRequest> = {}) =>
    db.annotations.create(directory, { ...input, ...fields }, () => {})
  const list = (cursor: string | null = null, pageSize = 10) => db.annotations.listMarks({ bookId, cursor, pageSize })
  return { db, bookId, create, list, input, offset, file }
}

const identify = (row: AnnotationRecord) => ({ bookId: row.bookId, annotationId: row.id, expectedUpdatedAt: row.updatedAt })

it('相同与重叠选区可共存，章节、摘录和笔记在重启后保留，书签与批注不能交换游标', async () => {
  const { db, bookId, create, list, offset, file } = await setup()
  const first = await create()
  const second = await create({ kind: 'underline' })
  const third = await create({ kind: 'note', note: '保留原样\n第二行', start: createTxtLocator(offset + 1, text.length), quote: '光😀' })
  expect(first).toMatchObject({ kind: 'highlight', quote: '晨光😀', chapterTitle: '第一章 旅程', createdAt: now, updatedAt: now })
  expect(second.chapterId).toBe(first.chapterId)
  expect(first.chapterId).toBeTruthy()
  const bookmark = await create({ kind: 'bookmark', end: null, quote: null })
  await create({ kind: 'bookmark', start: createTxtLocator(0, text.length), end: null, quote: null })
  const a = await list(null, 2)
  const b = await list(a.nextCursor, 2)
  expect(b.nextCursor).toBeNull()
  const marks = [first, second, third].sort((left, right) => left.id.localeCompare(right.id))
  expect([...a.items, ...b.items]).toEqual(marks)
  const bookmarks = await db.annotations.list({ bookId, cursor: null, pageSize: 1 })
  await expect(list(bookmarks.nextCursor)).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
  await expect(db.annotations.list({ bookId, cursor: a.nextCursor, pageSize: 1 })).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
  expect(db.annotations.deleteMark(identify(bookmark))).toBe(false)
  expect(db.annotations.deleteBookmark({ bookId, annotationId: first.id })).toBe(false)
  db.close()
  const reopened = createSqliteRepositoryContext(database.connection.open())
  expect(await reopened.annotations.listMarks({ bookId, cursor: null, pageSize: 10 })).toEqual({ items: marks, nextCursor: null })
  expect(await readFile(file, 'utf8')).toBe(text)
})

it('同毫秒编辑也推进版本，过期修改和跨书删除不能覆盖数据，孤立摘录可继续编辑', async () => {
  const { create, list, db, bookId } = await setup()
  const first = await create()
  const update = { ...identify(first), kind: 'note' as const, note: '新笔记' }
  const edited = db.annotations.update(update)
  expect(edited).toEqual({ ...first, kind: 'note', note: '新笔记', updatedAt: '2026-12-17T01:00:00.001Z' })
  expect(() => db.annotations.update(update)).toThrow(BookmarkConflict)
  expect(() => db.annotations.deleteMark(identify(first))).toThrow(BookmarkConflict)
  const otherFile = path.join(database.directory, '另一本.txt')
  await writeFile(otherFile, '另一份正文')
  const other = await new BookImportService(database.directory, db.library).import(otherFile)
  expect(db.annotations.deleteMark({ ...identify(edited), bookId: other.id })).toBe(false)
  expect(() => db.annotations.update({ ...update, bookId: other.id })).toThrow()
  database.connection.database.prepare('UPDATE annotations SET orphaned = 1 WHERE book_id = ?').run(bookId)
  const orphan = db.annotations.update({ ...identify(edited), kind: 'underline', note: null })
  expect(orphan).toMatchObject({ orphaned: true, quote: first.quote, note: null, kind: 'underline' })
  expect((await list()).items).toEqual([orphan])
  expect(db.annotations.deleteMark(identify(orphan))).toBe(true)
  expect(db.annotations.deleteMark(identify(orphan))).toBe(false)
  expect((await list()).items).toEqual([])
})

it('跨读取块核对摘录、两端上下文和正文摘要，拒绝伪造、越界或截断字符', async () => {
  const body = 'x'.repeat(65532) + '晨光😀尾声'
  const { create, list, offset, bookId } = await setup(body)
  const start = createTxtLocator(offset, body.length, { exact: '晨光😀', prefix: 'xxx', suffix: '尾' })
  const end = createTxtLocator(offset + 4, body.length, { exact: '尾声', prefix: 'xxx晨光😀' })
  const real = await create({ start, end })
  await expect(create({ quote: '伪造😀' })).rejects.toBeInstanceOf(BookmarkConflict)
  await expect(create({ end: { ...end, quote: { exact: '错字' } } })).rejects.toThrow()
  await expect(create({ contentHash: '0'.repeat(64) })).rejects.toBeInstanceOf(BookmarkConflict)
  await expect(create({ quote: '晨光\ud83d', end: createTxtLocator(offset + 3, body.length) })).rejects.toThrow()
  await expect(create({ start: createTxtLocator(body.length, body.length), end: createTxtLocator(body.length + 4, body.length + 4) }))
    .rejects.toMatchObject({ code: 'INVALID_REQUEST' })
  await writeFile(path.join(database.directory, 'books', bookId, 'content.txt'), 'y' + body.slice(1))
  await expect(create()).rejects.toBeInstanceOf(BookmarkConflict)
  expect((await list()).items).toEqual([real])
})

it('拒绝损坏的持久化范围及不合法的编辑，保留软删除书籍中的批注', async () => {
  const { db, bookId, create, list } = await setup()
  const mark = await create()
  expect(() => db.annotations.update({ ...identify(mark), kind: 'note', note: '  ' })).toThrow()
  await db.books.softDelete(bookId)
  await expect(list()).rejects.toMatchObject({ code: 'BOOK_NOT_FOUND' })
  expect(() => db.annotations.deleteMark(identify(mark))).toThrow()
  const sql = database.connection.database
  sql.prepare('UPDATE books SET deleted_at = NULL WHERE id = ?').run(bookId)
  expect((await list()).items).toEqual([mark])
  sql.prepare('UPDATE annotations SET end_locator_json = start_locator_json WHERE id = ?').run(mark.id)
  await expect(list()).rejects.toMatchObject({ reason: 'CORRUPT' })
})
