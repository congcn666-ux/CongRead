// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest'
import { createTestDatabase } from '../../src/main/db/connection'
import { AppError } from '../../src/main/services/errors'
import type { SearchDocument, SearchFieldUpdate } from '../../src/main/services/search/contracts'
import { SearchRepository, MAX_SEARCH_TEXT_UNITS_PER_BOOK } from '../../src/main/services/search/repository'
import { MAX_SEARCH_CHUNKS_PER_BOOK } from '../../src/main/services/search/repository'
import { chunkTxtDocument } from '../../src/main/services/search/txt-chunks'
import { SEARCH_FIELDS, type SearchField } from '../../src/shared/search'

const fixtures: ReturnType<typeof createTestDatabase>[] = []
afterEach(() => { for (const fixture of fixtures.splice(0)) fixture.dispose() })
const book = { id: 'book-1', contentHash: 'a'.repeat(64) }
const other = { id: 'book-2', contentHash: 'b'.repeat(64) }
const facts = { ...book, format: 'txt' as const, status: 'unread' as const, deletedAt: null, tagIds: [] }
function doc(field: SearchField, text: string, target = book, sourceId: string = field): SearchDocument<'txt'> {
  return { schemaVersion: 1, indexVersion: 1, id: `${target.id}:${field}:${sourceId}:0`, bookId: target.id, contentHash: target.contentHash,
    sourceId, field, format: 'txt', locator: { schemaVersion: 1, format: 'txt', offset: 0 }, chunkIndex: 0, sourceOffset: 0,
    ownedLength: text.length, text }
}
function fixture() {
  const value = createTestDatabase(); fixtures.push(value)
  const repository = new SearchRepository(value.connection)
  repository.replaceBook(book, SEARCH_FIELDS.map((field) => doc(field, `旧内容${field}`)))
  repository.replaceBook(other, [doc('body', '另书正文', other)])
  const update = (fields: readonly SearchField[], extra: Partial<SearchFieldUpdate> = {}): SearchFieldUpdate => ({
    bookId: book.id, contentHash: book.contentHash, expectedContentHash: book.contentHash, expectedGeneration: repository.getGeneration(), fields, ...extra,
  })
  const rows = () => value.connection.database.prepare('SELECT * FROM search_chunks ORDER BY id').all()
  const status = () => value.connection.database.prepare('SELECT * FROM search_books ORDER BY book_id').all()
  const query = (keyword: string, field?: SearchField) => repository.queryBook(facts, { schemaVersion: 1, keyword,
    scope: { kind: 'book', bookId: book.id }, filters: field ? { fields: [field] } : {} })
  const integrity = () => {
    expect(value.connection.database.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    expect(value.connection.database.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok')
    value.connection.database.exec("INSERT INTO search_fts(search_fts,rank) VALUES ('integrity-check',1)")
  }
  return { ...value, repository, update, rows, status, query, integrity }
}

describe('SEARCH-CORE-05A 字段级事务更新', () => {
  it('章节字段与其修订在同一事务更新，其他字段及书籍保持不变', () => {
    const { repository, update, rows, connection } = fixture()
    const previous = rows().filter((row) => row.book_id !== book.id || row.field !== 'chapter')
    const revision = '3'.repeat(64), generation = repository.getGeneration()
    expect(repository.updateFields(update(['chapter']), [doc('chapter', '更新章节')], revision).state).toBe('ready')
    expect(connection.database.prepare('SELECT chapter_revision FROM search_books WHERE book_id=?').get(book.id)?.chapter_revision).toBe(revision)
    expect(repository.getStatus({ ...book, chapterRevision: revision }).state).toBe('ready')
    expect(repository.getStatus({ ...book, chapterRevision: '4'.repeat(64) })).toMatchObject({ state: 'stale', staleReason: 'facts-changed' })
    expect(rows().filter((row) => row.book_id !== book.id || row.field !== 'chapter')).toEqual(previous)
    const before = rows()
    expect(() => repository.updateFields(update(['chapter']), [], 'bad')).toThrow(AppError)
    expect(rows()).toEqual(before)
    expect(repository.getGeneration()).not.toBe(generation)
  })

  it.each(SEARCH_FIELDS)('替换 %s 字段仅改变所选内容，保留其他字段/书籍的行与 postings', (field) => {
    const { repository, update, rows, query, integrity, connection } = fixture()
    const retained = rows().filter((row) => row.book_id !== book.id || row.field !== field)
    const generation = repository.getGeneration()
    expect(repository.updateFields(update([field]), [doc(field, `新内容${field}`)]).state).toBe('ready')
    expect(rows().filter((row) => row.book_id !== book.id || row.field !== field)).toEqual(retained)
    expect(query('旧内容', field).total).toBe(0)
    expect(query('新内容', field).total).toBe(1)
    expect(query('旧内容').total).toBe(7)
    expect(repository.getGeneration()).not.toBe(generation)
    expect(connection.database.prepare('SELECT chunk_count FROM search_books WHERE book_id=?').get(book.id)?.chunk_count).toBe(8)
    integrity()
  })
  it('同字段多来源替换移除已删除标签/章节/书签/笔记；空列表清除字段不影响正文', () => {
    const { repository, update, query, integrity } = fixture()
    for (const field of ['tag', 'chapter', 'bookmark', 'note'] as const) {
      repository.updateFields(update([field]), [doc(field, '共同词第一项', book, 'first'), doc(field, '共同词第二项', book, 'second')])
      expect(query('共同词', field).total).toBe(2)
      repository.updateFields(update([field]), [doc(field, '共同词第二项', book, 'second')])
      expect(query('共同词', field).items.map((item) => item.sourceId)).toEqual(['second'])
      repository.updateFields(update([field]), [])
      expect(query('共同词', field).total).toBe(0)
    }
    expect(query('旧内容', 'body').total).toBe(1)
    integrity()
  })
  it('正文 hash 改变必须包含完整正文更新，返回新 hash，旧分页游标失效', () => {
    const { repository, update, query, integrity } = fixture()
    const first = repository.queryBook(facts, { schemaVersion: 1, keyword: '旧内容', scope: { kind: 'book', bookId: book.id }, pageSize: 1 })
    expect(first.nextCursor).not.toBeNull()
    const nextBook = { ...book, contentHash: 'c'.repeat(64) }
    const oldGeneration = repository.getGeneration()
    expect(() => repository.updateFields(update(['title'], { contentHash: nextBook.contentHash }), [doc('title', '不应发布', nextBook)])).toThrow(AppError)
    expect(repository.getGeneration()).toBe(oldGeneration)
    expect(repository.updateFields(update(['body', 'title'], { contentHash: nextBook.contentHash }),
      [doc('body', '更新正文🚀', nextBook), doc('title', '更新标题', nextBook)])).toMatchObject({ state: 'ready', contentHash: nextBook.contentHash })
    expect(repository.getStatus(book)).toMatchObject({ state: 'stale', staleReason: 'content-changed' })
    const nextFacts = { ...facts, contentHash: nextBook.contentHash }
    expect(repository.queryBook(nextFacts, { schemaVersion: 1, keyword: '更新正文', scope: { kind: 'book', bookId: book.id } }).total).toBe(1)
    expect(repository.queryBook(nextFacts, { schemaVersion: 1, keyword: '旧内容', scope: { kind: 'book', bookId: book.id } }).total).toBe(6)
    expect(() => repository.queryBook(nextFacts, { schemaVersion: 1, keyword: '旧内容', scope: { kind: 'book', bookId: book.id },
      pageSize: 1, cursor: first.nextCursor })).toThrow(AppError)
    expect(query('更新正文').state).toBe('unavailable')
    integrity()
  })
  it('过期代次/hash、未索引/旧索引版本和未知/重复字段一律拒绝，不修改旧快照', () => {
    const { repository, update, rows, status, connection } = fixture()
    const before = rows(), metadata = status(), generation = repository.getGeneration()
    for (const bad of [update(['title'], { expectedGeneration: 'obsolete' }), update(['title'], { expectedContentHash: other.contentHash }),
      update(['title'], { bookId: 'missing' }), update([]), update(['title', 'title']), update(['unknown'] as never),
      update(['title'], { expectedGeneration: '../path' }), update(['title'], { contentHash: 'bad' })]) {
      expect(() => repository.updateFields(bad, [])).toThrow(AppError)
      expect(rows()).toEqual(before); expect(status()).toEqual(metadata); expect(repository.getGeneration()).toBe(generation)
    }
    connection.database.prepare('UPDATE search_books SET index_version=2 WHERE book_id=?').run(book.id)
    expect(() => repository.updateFields(update(['title']), [])).toThrow(AppError)
    expect(rows()).toEqual(before); expect(repository.getGeneration()).toBe(generation)
  })
  it('不允许更新生成器越界到其他字段/书籍/hash/格式或破坏分块连续性', () => {
    const { repository, update, rows, status } = fixture()
    const before = rows(), metadata = status(), generation = repository.getGeneration()
    const title = doc('title', '替代标题')
    for (const documents of [[doc('body', '替代正文')], [doc('title', '另书标题', other)], [{ ...title, contentHash: other.contentHash }],
      [{ ...title, format: 'pdf', locator: { schemaVersion: 1, format: 'pdf', pageIndex: 0 } }], [{ ...title, chunkIndex: 1 }],
      [{ ...title, ownedLength: 2 }], [title, title]]) {
      expect(() => repository.updateFields(update(['title']), documents as SearchDocument[])).toThrow()
      expect(rows()).toEqual(before); expect(status()).toEqual(metadata); expect(repository.getGeneration()).toBe(generation)
    }
  })
  it('生成器异常/取消或写入故障，连同删除 postings 和元数据一起回滚', () => {
    const { repository, update, rows, status, connection, query, integrity } = fixture()
    const before = rows(), metadata = status(), generation = repository.getGeneration()
    function *broken(cancel: boolean) {
      yield doc('title', '替代标题')
      if (cancel) throw new AppError('CANCELLED', '任务已取消。')
      throw new Error('private generator failure')
    }
    for (const cancel of [true, false]) expect(() => repository.updateFields(update(['title']), broken(cancel))).toThrow()
    connection.database.exec("CREATE TRIGGER fail_update BEFORE INSERT ON search_chunks BEGIN SELECT RAISE(ABORT,'failure'); END")
    expect(() => repository.updateFields(update(['title']), [doc('title', '替代标题')])).toThrow()
    connection.database.exec('DROP TRIGGER fail_update')
    expect(rows()).toEqual(before); expect(status()).toEqual(metadata); expect(repository.getGeneration()).toBe(generation)
    expect(query('旧内容', 'title').total).toBe(1); expect(query('替代标题').total).toBe(0)
    integrity()
  })
  it('不信任调用者在迭代期间修改更新目标或字段数组，不会扩权删除其他字段', () => {
    const { repository, update, query } = fixture()
    const fields: SearchField[] = ['title'], mutable = { ...update(fields) }
    function *changed() {
      mutable.bookId = other.id; mutable.contentHash = other.contentHash; fields.push('body')
      yield doc('title', '独立标题')
    }
    repository.updateFields(mutable, changed())
    expect(query('独立标题').total).toBe(1)
    expect(query('旧内容', 'body').total).toBe(1)
    expect(repository.getStatus(other).state).toBe('ready')
  })
  it('累计限制包含保留字段及 NUL/非 BMP，不按 SQLite length(text) 漏算', () => {
    const { repository, update, rows, status } = fixture()
    // The retained body is 4096 UTF-16 units, but SQLite length(text) sees only one before NUL.
    const body = 'x\0' + '🚀'.repeat(2047)
    repository.updateFields(update(['body']), [doc('body', body)])
    const before = rows(), metadata = status(), generation = repository.getGeneration()
    function *oversized() {
      for (let index = 0; index < MAX_SEARCH_TEXT_UNITS_PER_BOOK / 4096; index++) {
        yield doc('note', 'n'.repeat(4096), book, `note-${index}`)
      }
    }
    expect(() => repository.updateFields(update(['note']), oversized())).toThrow('安全大小限制')
    expect(rows()).toEqual(before); expect(status()).toEqual(metadata); expect(repository.getGeneration()).toBe(generation)
  }, 30_000)
  it('分块数量限制包含保留字段，超量时保留全量旧索引与代次', () => {
    const { repository, update, connection, integrity } = fixture()
    function *many() {
      for (let index = 0; index < MAX_SEARCH_CHUNKS_PER_BOOK; index++) yield doc('body', 'x', book, `body-${index}`)
    }
    repository.replaceBook(book, many())
    const generation = repository.getGeneration()
    expect(() => repository.updateFields(update(['title']), [doc('title', '新标题')])).toThrow('安全大小限制')
    expect(repository.getGeneration()).toBe(generation)
    expect(connection.database.prepare('SELECT count(*) AS n FROM search_chunks WHERE book_id=?').get(book.id)?.n).toBe(MAX_SEARCH_CHUNKS_PER_BOOK)
    integrity()
  }, 30_000)
  it('正文跨块重叠更新仍只归属一次，元数据更新也使旧分页失效', () => {
    const { repository, update, query, integrity } = fixture()
    const text = 'x'.repeat(4095) + '跨块词🚀' + 'x'.repeat(5000) + '跨块词'
    repository.updateFields(update(['body']), chunkTxtDocument({ id: 'text', bookId: book.id, text,
      locator: { schemaVersion: 1, format: 'txt', offset: 0 } }, book.contentHash))
    const first = repository.queryBook(facts, { schemaVersion: 1, scope: { kind: 'book', bookId: book.id }, keyword: '跨块词', pageSize: 1 })
    expect(first.total).toBe(2); expect(first.items[0]!.locator).toMatchObject({ offset: text.indexOf('跨块词') })
    repository.updateFields(update(['author', 'description']), [doc('author', '新作者'), doc('description', '新描述')])
    expect(query('跨块词').items.map((item) => item.matchOffset)).toEqual([text.indexOf('跨块词'), text.lastIndexOf('跨块词')])
    expect(() => repository.queryBook(facts, { schemaVersion: 1, scope: { kind: 'book', bookId: book.id }, keyword: '跨块词',
      pageSize: 1, cursor: first.nextCursor })).toThrow(AppError)
    integrity()
  })
})
