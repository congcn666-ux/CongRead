// @vitest-environment node
import { createHash, randomUUID } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { createTestDatabase, DatabaseConnection } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { analyzeTxtChapters } from '../../src/main/services/chapters/outline'
import { createChapterSearchSourceReader } from '../../src/main/services/search/chapter-source-reader'
import type { Book } from '../../src/shared/models'

const databases: ReturnType<typeof createTestDatabase>[] = [], extra: DatabaseConnection[] = []
afterEach(() => {
  for (const connection of extra.splice(0)) connection.close()
  for (const database of databases.splice(0)) database.dispose()
  vi.restoreAllMocks()
})
async function fixture(count = 1) {
  const database = createTestDatabase(); databases.push(database)
  const repositories = createSqliteRepositoryContext(database.connection)
  const ids: string[] = []
  for (let index = 0; index < count; index++) {
    const text = `第一章 标题\n\n正文${index}`
    const book: Book = { id: `book-${index}`, title: `样书${index}`, originalFileName: '样书.txt', originalPath: 'Z:\\synthetic\\source.txt',
      sourceEncoding: 'utf-8', contentHash: createHash('sha256').update(text).digest('hex'), contentLength: text.length,
      importedAt: '2026-10-16T00:00:00.000Z', lastReadAt: null, progress: { anchorOffset: 0, percentage: 0, updatedAt: null } }
    await repositories.library.add(book)
    repositories.chapters.replace({ bookId: book.id, contentHash: book.contentHash, expectedGeneration: null,
      generation: randomUUID(), outline: analyzeTxtChapters(text) })
    ids.push(book.id)
  }
  const page = vi.spyOn(repositories.chapters, 'getPage')
  return { database, repositories, ids, page, read: createChapterSearchSourceReader(repositories.chapters) }
}

it('同一 SQLite 修订复用冻结快照，Main 直接写入立即使缓存失效', async () => {
  const f = await fixture(), id = f.ids[0]
  const first = f.read(id)
  expect(f.read(id)).toBe(first); expect(f.page).toHaveBeenCalledOnce()
  f.database.connection.database.prepare('UPDATE chapters SET hidden=1 WHERE book_id=?').run(id)
  const hidden = f.read(id)
  expect(hidden).not.toBe(first); expect(hidden.documents).toHaveLength(0)
  expect(hidden.revision).not.toBe(first.revision)
  expect(f.page).toHaveBeenCalledTimes(2)
})

it('其他真实连接的提交通过 data_version 使快照失效', async () => {
  const f = await fixture(), id = f.ids[0], first = f.read(id)
  const writer = new DatabaseConnection(f.database.connection.filename).open(); extra.push(writer)
  writer.database.prepare('UPDATE chapters SET title=? WHERE book_id=?').run('第一章 新标题', id)
  const changed = f.read(id)
  expect(changed.revision).not.toBe(first.revision)
  expect(changed.documents[0].source.text).toBe('第一章 新标题')
})

it('schema 变化及连接关闭重开都不复用旧快照', async () => {
  const f = await fixture(), id = f.ids[0], first = f.read(id)
  f.database.connection.database.exec('CREATE TABLE unrelated_revision_probe(id INTEGER)')
  const next = f.read(id)
  expect(next).not.toBe(first)
  f.database.connection.close(); f.database.connection.open()
  expect(f.read(id)).not.toBe(next)
})

it('最多保留四本目录，淘汰后重新从事实库捕获', async () => {
  const f = await fixture(5), first = f.read(f.ids[0])
  for (const id of f.ids.slice(1)) f.read(id)
  expect(f.page).toHaveBeenCalledTimes(5)
  expect(f.read(f.ids[0])).not.toBe(first)
  expect(f.page).toHaveBeenCalledTimes(6)
})
