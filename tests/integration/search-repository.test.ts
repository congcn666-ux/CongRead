// @vitest-environment node
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { createTestDatabase, DatabaseConnection } from '../../src/main/db/connection'
import { migrateDatabase } from '../../src/main/db/migrations'
import { DATABASE_MIGRATIONS } from '../../src/main/db/schema'
import { AppError } from '../../src/main/services/errors'
import type { SearchDocument } from '../../src/main/services/search/contracts'
import { SearchRepository, SEARCH_CACHE_APPLICATION_ID, MAX_SEARCH_CHUNKS_PER_BOOK, MAX_SEARCH_TEXT_UNITS_PER_BOOK } from '../../src/main/services/search/repository'

const fixtures: ReturnType<typeof createTestDatabase>[] = []
afterEach(() => { for (const fixture of fixtures.splice(0)) fixture.dispose() })
const book = { id: 'book-1', contentHash: 'a'.repeat(64) }
const other = { id: 'book-2', contentHash: 'b'.repeat(64) }
function fixture() {
  const value = createTestDatabase()
  fixtures.push(value)
  return { ...value, repository: new SearchRepository(value.connection) }
}
function document(text: string, target = book): SearchDocument<'txt'> {
  return { schemaVersion: 1, indexVersion: 1, id: `${target.id}:chunk`, bookId: target.id, contentHash: target.contentHash,
    sourceId: 'body', field: 'body', format: 'txt', locator: { schemaVersion: 1, format: 'txt', offset: 0 },
    chunkIndex: 0, sourceOffset: 0, ownedLength: text.length, text }
}
function matches(connection: DatabaseConnection, keyword: string): number {
  return Number(connection.database.prepare('SELECT count(*) AS n FROM search_fts WHERE search_fts MATCH ?').get(`"${keyword}"`)?.n)
}

describe('SEARCH-CORE-03A 独立可重建缓存', () => {
  it('章节事实修订与索引原子绑定，变化时标记过期而保留旧缓存', () => {
    const { repository, connection } = fixture(), first = '1'.repeat(64), second = '2'.repeat(64)
    expect(repository.replaceBook({ ...book, chapterRevision: first }, [document('目录正文')]).state).toBe('ready')
    const generation = repository.getGeneration()
    expect(connection.database.prepare('SELECT chapter_revision FROM search_books WHERE book_id=?').get(book.id)?.chapter_revision).toBe(first)
    expect(repository.getStatus({ ...book, chapterRevision: first }).state).toBe('ready')
    expect(repository.getStatus({ ...book, chapterRevision: second })).toMatchObject({ state: 'stale', staleReason: 'facts-changed' })
    expect(repository.getGeneration()).toBe(generation)
    expect(matches(connection, '目录正')).toBe(1)
    expect(() => repository.replaceBook({ ...book, chapterRevision: 'bad' }, [])).toThrow(AppError)
    expect(repository.getGeneration()).toBe(generation)
  })

  it('无章节修订列的既有缓存只读保留，可识别为待重建但不就地改写', () => {
    const { repository, connection } = fixture()
    repository.replaceBook(book, [document('旧缓存正文')])
    const generation = repository.getGeneration()
    connection.database.exec('ALTER TABLE search_books DROP COLUMN chapter_revision')
    const old = new SearchRepository(connection, { readOnly: true })
    expect(old.getStatus(book).state).toBe('ready')
    expect(old.getStatus({ ...book, chapterRevision: '1'.repeat(64) }))
      .toMatchObject({ state: 'stale', staleReason: 'facts-changed' })
    expect(() => old.replaceBook({ ...book, chapterRevision: '1'.repeat(64) }, [])).toThrow(AppError)
    expect(old.getGeneration()).toBe(generation)
    expect(matches(connection, '旧缓存正')).toBe(1)
  })

  it('创建、关闭重开、按正文 hash 判断过期，不改写输入事实', () => {
    const value = fixture()
    const before = { ...book }
    expect(value.repository.getStatus(book).state).toBe('unindexed')
    const generation = value.repository.getGeneration()
    expect(value.repository.replaceBook(book, [document('一起阅读星河 CongRead')]).state).toBe('ready')
    expect(book).toEqual(before)
    expect(matches(value.connection, '阅读星')).toBe(1)
    expect(matches(value.connection, 'CONGREAD')).toBe(1)
    expect(value.repository.getGeneration()).not.toBe(generation)
    expect(value.connection.database.prepare('PRAGMA application_id').get()?.application_id).toBe(SEARCH_CACHE_APPLICATION_ID)
    expect(value.connection.database.prepare('PRAGMA trusted_schema').get()?.trusted_schema).toBe(0)
    value.connection.close()
    value.connection.open()
    const reopened = new SearchRepository(value.connection)
    expect(reopened.getStatus(book).state).toBe('ready')
    expect(reopened.getStatus({ ...book, contentHash: other.contentHash })).toMatchObject({ state: 'stale', staleReason: 'content-changed' })
    expect(matches(value.connection, '阅读星')).toBe(1)
  })

  it('重建只替换单书，删除移除 postings；重复删除不旋转代次', () => {
    const { repository, connection } = fixture()
    repository.replaceBook(book, [document('旧书内容')])
    repository.replaceBook(other, [document('另书内容', other)])
    const generation = repository.getGeneration()
    repository.replaceBook(book, [document('新书内容')])
    expect(matches(connection, '旧书内')).toBe(0)
    expect(matches(connection, '新书内')).toBe(1)
    expect(matches(connection, '另书内')).toBe(1)
    expect(repository.getGeneration()).not.toBe(generation)
    expect(repository.deleteBook(book.id)).toBe(true)
    expect(repository.getStatus(book).state).toBe('unindexed')
    expect(matches(connection, '新书内')).toBe(0)
    expect(matches(connection, '另书内')).toBe(1)
    const deletedGeneration = repository.getGeneration()
    expect(repository.deleteBook(book.id)).toBe(false)
    expect(repository.getGeneration()).toBe(deletedGeneration)
    expect(connection.database.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    expect(connection.database.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok')
    connection.database.exec("INSERT INTO search_fts(search_fts,rank) VALUES ('integrity-check',1)")
  })

  it('生成器中途抛错或取消均完整回滚，旧索引与代次仍可用', () => {
    const { repository, connection } = fixture()
    repository.replaceBook(book, [document('原始正文')])
    const generation = repository.getGeneration()
    function *broken() { yield document('替代正文'); throw new Error('untrusted private failure') }
    function *cancelled() { yield document('替代正文'); throw new AppError('CANCELLED', '任务已取消。') }
    expect(() => repository.replaceBook(book, broken())).toThrow('无法访问书库')
    expect(() => repository.replaceBook(book, cancelled())).toThrow('任务已取消')
    expect(repository.getGeneration()).toBe(generation)
    expect(matches(connection, '原始正')).toBe(1)
    expect(matches(connection, '替代正')).toBe(0)
    expect(repository.getStatus(book).state).toBe('ready')
  })

  it('未知数据库与真实事实库均拒绝初始化，无 DROP、迁移或数据变化', () => {
    const value = createTestDatabase()
    fixtures.push(value)
    migrateDatabase(value.connection, DATABASE_MIGRATIONS)
    value.connection.database.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    const before = readFileSync(value.connection.filename)
    expect(() => new SearchRepository(value.connection)).toThrow('无法访问书库')
    value.connection.database.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    expect(readFileSync(value.connection.filename)).toEqual(before)
    expect(value.connection.database.prepare('PRAGMA application_id').get()?.application_id).toBe(0)
    const unknown = createTestDatabase()
    fixtures.push(unknown)
    unknown.connection.database.exec('CREATE TABLE foreign_data(value TEXT); INSERT INTO foreign_data VALUES (\'preserve\')')
    expect(() => new SearchRepository(unknown.connection)).toThrow()
    expect(unknown.connection.database.prepare('SELECT value FROM foreign_data').get()?.value).toBe('preserve')
  })

  it('数据 shape、分块缺口、重复和不一致重叠拒绝提交，不丢原索引', () => {
    const { repository, connection } = fixture()
    repository.replaceBook(book, [document('原始正文')])
    const first = { ...document('阅读星河'), ownedLength: 2 }
    const second = { ...document('星河'), id: 'second', chunkIndex: 1, sourceOffset: 2,
      locator: { schemaVersion: 1 as const, format: 'txt' as const, offset: 2 } }
    for (const input of [[document('a'), document('b')], [{ ...document('a'), bookId: other.id }],
      [{ ...document('a'), contentHash: other.contentHash }], [{ ...document('a'), chunkIndex: 1 }],
      [first], [first, { ...second, sourceOffset: 3 }], [first, { ...second, text: '夜色' }],
      [first, { ...second, locator: { ...second.locator, offset: 3 } }],
      [first, { ...second, chunkIndex: 2 }], [{ ...document('a'), ownedLength: -1 }],
    ]) expect(() => repository.replaceBook(book, input)).toThrow()
    expect(matches(connection, '原始正')).toBe(1)
    repository.replaceBook(book, [first, second])
    expect(matches(connection, '阅读星')).toBe(1)
    expect(matches(connection, '原始正')).toBe(0)
  })

  it('空文档集可重建；正文 NUL、HTML 和非 BMP 原样保存，不记录或执行正文', () => {
    const { repository, connection } = fixture()
    const text = '前\0阅读星河🚀<script>literal</script>'
    repository.replaceBook(book, [document(text)])
    expect(connection.database.prepare('SELECT body FROM search_chunks').get()?.body).toBe(text)
    expect(matches(connection, '阅读星')).toBe(1)
    expect(matches(connection, 'script')).toBe(1)
    repository.replaceBook(book, [])
    expect(repository.getStatus(book).state).toBe('ready')
    expect(matches(connection, '阅读星')).toBe(0)
    expect(connection.database.prepare('SELECT chunk_count FROM search_books').get()?.chunk_count).toBe(0)
  })

  it('数据库写入失败时连同删除 postings 一起回滚，不发布半份索引', () => {
    const { repository, connection } = fixture()
    repository.replaceBook(book, [document('原始正文')])
    const generation = repository.getGeneration()
    // Failure injection is confined to the fixture; production uses no triggers.
    connection.database.exec("CREATE TRIGGER reject_chunk BEFORE INSERT ON search_chunks BEGIN SELECT RAISE(ABORT,'failure'); END")
    expect(() => repository.replaceBook(book, [document('替代正文')])).toThrow()
    expect(repository.getGeneration()).toBe(generation)
    expect(matches(connection, '原始正')).toBe(1)
    expect(matches(connection, '替代正')).toBe(0)
    connection.database.exec('DROP TRIGGER reject_chunk')
    expect(repository.replaceBook(book, [document('替代正文')]).state).toBe('ready')
  })

  it('超过分块数量限制回滚，并不信任生成器重复使用的可变对象', () => {
    const { repository, connection } = fixture()
    repository.replaceBook(book, [document('原始正文')])
    const generation = repository.getGeneration()
    function *oversized() {
      const reused = { ...document('x') }
      for (let index = 0; index <= MAX_SEARCH_CHUNKS_PER_BOOK; index++) {
        reused.id = `chunk-${index}`
        reused.sourceId = `source-${index}`
        yield reused
      }
    }
    expect(() => repository.replaceBook(book, oversized())).toThrow('安全大小限制')
    expect(repository.getGeneration()).toBe(generation)
    expect(matches(connection, '原始正')).toBe(1)
    expect(connection.database.prepare('SELECT chunk_count FROM search_books WHERE book_id=?').get(book.id)?.chunk_count).toBe(1)
  }, 30_000)

  it('累计文本上限包含所有来源，超量不得截断并发布不完整索引', () => {
    const { repository, connection } = fixture()
    repository.replaceBook(book, [document('原始正文')])
    const generation = repository.getGeneration()
    function *oversizedText() {
      const base = document('x'.repeat(4096))
      for (let index = 0; index <= MAX_SEARCH_TEXT_UNITS_PER_BOOK / base.text.length; index++) {
        yield { ...base, id: `chunk-${index}`, sourceId: `source-${index}` }
      }
    }
    expect(() => repository.replaceBook(book, oversizedText())).toThrow('安全大小限制')
    expect(repository.getGeneration()).toBe(generation)
    expect(matches(connection, '原始正')).toBe(1)
  }, 30_000)

  it('输入迭代期间改变书籍对象或前块定位，不能重定向缓存写入或绕过连续性校验', () => {
    const { repository, connection } = fixture()
    repository.replaceBook(book, [document('原始正文')])
    repository.replaceBook(other, [document('另书正文', other)])
    const mutableBook = { ...book }
    function *redirected() {
      mutableBook.id = other.id
      mutableBook.contentHash = other.contentHash
      yield document('改写另书', mutableBook)
    }
    expect(() => repository.replaceBook(mutableBook, redirected())).toThrow()
    expect(matches(connection, '原始正')).toBe(1)
    expect(matches(connection, '另书正')).toBe(1)
    expect(matches(connection, '改写另')).toBe(0)
    const locator = { schemaVersion: 1 as const, format: 'txt' as const, offset: 0 }
    function *reusedLocator() {
      yield { ...document('阅读星河'), locator, ownedLength: 2 }
      locator.offset = 2
      yield { ...document('星河'), locator, id: 'second', chunkIndex: 1, sourceOffset: 2 }
    }
    expect(repository.replaceBook(book, reusedLocator()).state).toBe('ready')
    expect(matches(connection, '阅读星')).toBe(1)
  })
})
