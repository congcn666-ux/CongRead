// @vitest-environment node
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTestDatabase } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { SqliteAnnotationsRepository } from '../../src/main/db/annotations-repository'
import { BookmarkConflict } from '../../src/main/services/bookmark-excerpt'
import { analyzeTxtChapters } from '../../src/main/services/chapters/outline'
import { createTxtLocator } from '../../src/shared/locator'
import type { AnnotationCreateRequest } from '../../src/shared/ipc'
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
  return { database, context, book, directory, filename, create, analyze, count }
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
    await expect(f.create(pos)).rejects.toBeInstanceOf(BookmarkConflict)
    expect(f.count()).toBe(1)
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
