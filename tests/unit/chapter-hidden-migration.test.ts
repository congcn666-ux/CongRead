// @vitest-environment node
import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { createTestDatabase } from '../../src/main/db/connection'
import { SqliteBookRepository, SqliteLibraryRepository } from '../../src/main/db/repositories'
import { createTxtChapterId } from '../../src/main/db/chapters-repository'
import { migrateDatabase, migrationChecksum, type SchemaMigration } from '../../src/main/db/migrations'
import { DATABASE_MIGRATIONS } from '../../src/main/db/schema'
import { analyzeTxtChapters } from '../../src/main/services/chapters/outline'
import type { Book } from '../../src/shared/models'

const now = '2026-11-09T00:00:00.000Z', text = '第一卷 起点\n\n第一章 初见\n正文😀\n\n第二章 后续\n尾声'
const fixtures: ReturnType<typeof createTestDatabase>[] = []
afterEach(() => { for (const fixture of fixtures.splice(0)) fixture.dispose() })
async function setup(version = 3, withChapters = true) {
  const fixture = createTestDatabase(); fixtures.push(fixture)
  migrateDatabase(fixture.connection, DATABASE_MIGRATIONS.slice(0, version))
  const db = fixture.connection.database
  const library = new SqliteLibraryRepository(new SqliteBookRepository(fixture.connection, () => now))
  const book: Book = { id: 'book-1', title: '迁移样本', originalFileName: '样本.txt', originalPath: 'Z:\\synthetic\\样本.txt', sourceEncoding: 'utf-8',
    contentHash: createHash('sha256').update(text).digest('hex'), contentLength: text.length, importedAt: now,
    lastReadAt: null, progress: { anchorOffset: 0, percentage: 0, updatedAt: null } }
  await library.add(book)
  if (withChapters) {
    const outline = analyzeTxtChapters(text)
    const ids = outline.chapters.map((row) => createTxtChapterId(book.id, book.contentHash, row.start.offset))
    for (const row of outline.chapters) db.prepare(`INSERT INTO chapters(id, book_id, parent_id, title, level, sort_order,
      locator_schema_version, locator_format, start_locator_json, end_locator_json, rule_version, hidden)
      VALUES (?, ?, ?, ?, ?, ?, 1, 'txt', ?, ?, 1, ?)`).run(ids[row.order], book.id,
        row.parentOrder === null ? null : ids[row.parentOrder], row.title, row.level, row.order,
        JSON.stringify(row.start), JSON.stringify(row.end), row.order === 1 ? 1 : 0)
    if (version >= 3) db.prepare("INSERT INTO chapter_analyses VALUES (?, 'txt', ?, ?, 1, ?, ?, ?)")
      .run(book.id, book.contentHash, text.length, randomUUID(), outline.chapters.length, now)
  }
  const data = () => Object.fromEntries(['books', 'reading_progress', 'chapters', 'schema_migrations',
    ...(version >= 3 ? ['chapter_analyses'] : [])].map((table) => [table, db.prepare(`SELECT * FROM ${table}`).all()]))
  return { fixture, db, book, data }
}

describe('v4 独立隐藏事实的严格迁移', () => {
  it.each([2, 3])('真实v%i可升级和重入，原应用记录和全部旧事实保持不变', async (version) => {
    const f = await setup(version, version === 3), before = f.data()
    migrateDatabase(f.fixture.connection, DATABASE_MIGRATIONS)
    const old = f.data()
    expect({ ...old, schema_migrations: old.schema_migrations.slice(0, version) }).toEqual(before)
    const hidden = f.db.prepare('SELECT * FROM chapter_hidden_choices').all()
    expect(hidden).toHaveLength(version === 3 ? 1 : 0)
    const migrations = f.db.prepare('SELECT * FROM schema_migrations').all()
    migrateDatabase(f.fixture.connection, DATABASE_MIGRATIONS)
    expect(f.db.prepare('SELECT * FROM schema_migrations').all()).toEqual(migrations)
    expect(f.db.prepare('SELECT * FROM chapter_hidden_choices').all()).toEqual(hidden)
  })

  it('过期目录使用analysis的hash/长度回填，不能套用当前正文身份', async () => {
    const f = await setup()
    f.db.prepare('UPDATE books SET content_hash = ?, content_length = 1').run('f'.repeat(64))
    const before = f.data()
    migrateDatabase(f.fixture.connection, DATABASE_MIGRATIONS)
    expect(f.db.prepare('SELECT content_hash, content_length, title, start_offset FROM chapter_hidden_choices').get())
      .toEqual({ content_hash: f.book.contentHash, content_length: text.length, title: '第一章 初见', start_offset: text.indexOf('第一章') })
    expect(f.db.prepare('SELECT * FROM chapters').all()).toEqual(before.chapters)
    expect(f.db.prepare('SELECT * FROM books').all()).toEqual(before.books)
  })

  it('超过128本隐藏书籍分批校验回填，无漏重且不截断后续书籍', async () => {
    const f = await setup()
    f.fixture.connection.transaction((db) => {
      for (let index = 0; index < 130; index++) {
        const id = `other-${String(index).padStart(3, '0')}`, hash = createHash('sha256').update(id).digest('hex')
        db.prepare(`INSERT INTO books(id, format, title, imported_title, content_hash, original_file_name, content_length, imported_at)
          VALUES (?, 'txt', '回填样本', '回填样本', ?, '样本.txt', 10, ?)`).run(id, hash, now)
        db.prepare(`INSERT INTO chapters(id, book_id, title, level, sort_order, locator_schema_version, locator_format,
          start_locator_json, end_locator_json, rule_version, hidden) VALUES (?, ?, '第一章', 0, 0, 1, 'txt', ?, ?, 1, 1)`)
          .run(createTxtChapterId(id, hash, 0), id, JSON.stringify({ schemaVersion: 1, format: 'txt', offset: 0 }),
            JSON.stringify({ schemaVersion: 1, format: 'txt', offset: 10 }))
        db.prepare("INSERT INTO chapter_analyses VALUES (?, 'txt', ?, 10, 1, ?, 1, ?)").run(id, hash, randomUUID(), now)
      }
    })
    migrateDatabase(f.fixture.connection, DATABASE_MIGRATIONS)
    expect(f.db.prepare('SELECT count(*) AS n FROM chapter_hidden_choices').get()?.n).toBe(131)
    expect(f.db.prepare('SELECT count(*) AS n FROM chapter_hidden_state').get()?.n).toBe(131)
    expect(f.db.prepare("SELECT choice_count FROM chapter_hidden_state WHERE book_id = 'other-129'").get()?.choice_count).toBe(1)
  })

  it.each(['id', 'start-quote', 'start-offset', 'end-bounds', 'missing-analysis', 'analysis-count', 'analysis-time'] as const)(
    '%s旧隐藏拒绝且整批DDL/登记/回填回滚，不删除原记录换成功', async (kind) => {
      const f = await setup()
      if (kind === 'id') f.db.exec("UPDATE chapters SET id = 'invalid-id' WHERE sort_order = 1")
      if (kind === 'start-quote') f.db.prepare('UPDATE chapters SET start_locator_json = ? WHERE sort_order = 1')
        .run(JSON.stringify({ schemaVersion: 1, format: 'txt', offset: text.indexOf('第一章'), quote: { exact: 'not allowed' } }))
      if (kind === 'start-offset') f.db.prepare('UPDATE chapters SET start_locator_json = ? WHERE sort_order = 1')
        .run(JSON.stringify({ schemaVersion: 1, format: 'txt', offset: 1 }))
      if (kind === 'end-bounds') f.db.prepare('UPDATE chapters SET end_locator_json = ? WHERE sort_order = 1')
        .run(JSON.stringify({ schemaVersion: 1, format: 'txt', offset: text.length + 1 }))
      if (kind === 'missing-analysis') f.db.exec('DELETE FROM chapter_analyses')
      if (kind === 'analysis-count') f.db.exec('UPDATE chapter_analyses SET chapter_count = 0')
      if (kind === 'analysis-time') f.db.exec("UPDATE chapter_analyses SET updated_at = '2026-99-99T00:00:00.000Z'")
      const before = f.data()
      expect(() => migrateDatabase(f.fixture.connection, DATABASE_MIGRATIONS)).toThrow()
      expect(f.data()).toEqual(before)
      expect(f.db.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'chapter_hidden_%'").all()).toEqual([])
    })

  it('v2存在无法证明正文身份的hidden行也明确拒绝，不盲猜当前hash', async () => {
    const f = await setup(2), before = f.data()
    expect(() => migrateDatabase(f.fixture.connection, DATABASE_MIGRATIONS)).toThrow()
    expect(f.data()).toEqual(before)
    expect(f.db.prepare("SELECT name FROM sqlite_schema WHERE name = 'chapter_analyses'").all()).toEqual([])
  })

  it('回填已写事实后钩子异常整体回滚，修复后可重试', async () => {
    const f = await setup(), before = f.data(), v4 = DATABASE_MIGRATIONS[3]
    const broken = [...DATABASE_MIGRATIONS.slice(0, 3), { ...v4, data: { id: 'test-fault-backfill', run: (db: DatabaseSync) => {
      v4.data!.run(db); expect(db.prepare('SELECT count(*) AS n FROM chapter_hidden_choices').get()?.n).toBe(1)
      throw new Error('fault after backfill')
    } } }]
    expect(() => migrateDatabase(f.fixture.connection, broken)).toThrow()
    expect(f.data()).toEqual(before)
    expect(f.db.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'chapter_hidden_%'").all()).toEqual([])
    migrateDatabase(f.fixture.connection, DATABASE_MIGRATIONS)
    expect(f.db.prepare('SELECT revision, choice_count FROM chapter_hidden_state').get()).toEqual({ revision: 1, choice_count: 1 })
  })

  it('旧三元checksum不变，新钩子固定标识参与校验且修改后拒绝重入', async () => {
    for (const migration of DATABASE_MIGRATIONS.slice(0, 3)) {
      expect(migrationChecksum(migration)).toBe(createHash('sha256')
        .update(JSON.stringify([migration.version, migration.name, migration.sql])).digest('hex'))
    }
    const v4 = DATABASE_MIGRATIONS[3], changed = { ...v4, data: { ...v4.data!, id: 'different-backfill-v2' } }
    expect(migrationChecksum(changed)).not.toBe(migrationChecksum(v4))
    const f = await setup()
    migrateDatabase(f.fixture.connection, DATABASE_MIGRATIONS)
    expect(() => migrateDatabase(f.fixture.connection, [...DATABASE_MIGRATIONS.slice(0, 3), changed])).toThrow()
  })

  it.each(['async', 'thenable'] as const)('拒绝%s数据钩子，SQL和登记不留下半份结果', async (kind) => {
    const f = await setup(), before = f.data()
    const run = kind === 'async' ? async () => undefined : () => Promise.resolve()
    const broken: SchemaMigration = { ...DATABASE_MIGRATIONS[3], data: { id: 'invalid-hook', run: run as unknown as (db: DatabaseSync) => void } }
    expect(() => migrateDatabase(f.fixture.connection, [...DATABASE_MIGRATIONS.slice(0, 3), broken])).toThrow()
    expect(f.data()).toEqual(before)
    expect(f.db.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'chapter_hidden_%'").all()).toEqual([])
  })
})
