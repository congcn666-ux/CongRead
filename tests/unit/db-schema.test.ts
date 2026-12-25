// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest'
import { createTestDatabase } from '../../src/main/db/connection'
import { migrateDatabase } from '../../src/main/db/migrations'
import { DATABASE_MIGRATIONS } from '../../src/main/db/schema'

const fixtures: ReturnType<typeof createTestDatabase>[] = []
const now = '2026-09-05T00:00:00.000Z'
const locator = JSON.stringify({ schemaVersion: 1, format: 'txt', offset: 0 })

afterEach(() => { for (const fixture of fixtures.splice(0)) fixture.dispose() })

function database() {
  return migratedFixture().connection.database
}

function migratedFixture() {
  const fixture = createTestDatabase()
  fixtures.push(fixture)
  migrateDatabase(fixture.connection, DATABASE_MIGRATIONS)
  return fixture
}

function insertBook(db: ReturnType<typeof database>, id = 'book-1', hash = 'a'.repeat(64)) {
  db.prepare(`INSERT INTO books (
    id, format, title, author, description, imported_title, imported_author, imported_description,
    content_hash, source_encoding, original_file_name, original_path, content_length, imported_at
  ) VALUES (?, 'txt', '长夜', NULL, NULL, '长夜', NULL, NULL, ?, 'utf-8', '长夜.txt', NULL, 12, ?)`)
    .run(id, hash, now)
}

describe('首版数据库结构', () => {
  it('创建规定的 STRICT 业务表和查询索引，但不提前创建搜索表', () => {
    const db = database()
    const tables = db.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string; sql: string }>
    expect(tables.map(({ name }) => name)).toEqual([
      'annotations', 'assets', 'book_preferences', 'book_tags', 'books', 'chapter_analyses', 'chapter_hidden_choices', 'chapter_hidden_state', 'chapters', 'import_items', 'import_jobs',
      'legacy_migration_completion', 'reader_settings', 'reading_progress', 'reading_sessions',
      'schema_migrations', 'tags',
    ])
    expect(tables.every(({ sql }) => sql.endsWith('STRICT'))).toBe(true)
    expect(tables.some(({ name }) => name === 'search_documents')).toBe(false)
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })

    const indexes = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'index' AND sql IS NOT NULL ORDER BY name").all() as Array<{ name: string }>
    expect(indexes.map(({ name }) => name)).toEqual(expect.arrayContaining([
      'annotations_book_kind_order_idx', 'assets_book_kind_idx', 'book_tags_tag_idx',
      'books_library_order_idx', 'chapters_book_order_idx', 'import_items_job_state_idx',
      'import_jobs_state_created_idx', 'reading_sessions_book_time_idx', 'tags_name_idx',
    ]))
    expect(db.prepare("SELECT name, desc FROM pragma_index_xinfo('books_library_order_idx') WHERE key = 1 ORDER BY seqno").all()).toEqual([
      { name: 'deleted_at', desc: 0 }, { name: 'last_read_at', desc: 1 }, { name: 'imported_at', desc: 1 }, { name: 'id', desc: 0 },
    ])
    expect(db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'annotations_bookmark_txt_position_idx'").get()).toMatchObject({
      sql: expect.stringContaining("WHERE kind = 'bookmark'"),
    })
  })

  it('实际首版迁移可重入且保留原应用记录', () => {
    const fixture = migratedFixture()
    const before = fixture.connection.database.prepare('SELECT * FROM schema_migrations').all()
    migrateDatabase(fixture.connection, DATABASE_MIGRATIONS)
    expect(fixture.connection.database.prepare('SELECT * FROM schema_migrations').all()).toEqual(before)
  })

  it('仅有 v1 的数据库原样保留 v1 checksum 并兼容升级到 v3', () => {
    const fixture = createTestDatabase()
    fixtures.push(fixture)
    migrateDatabase(fixture.connection, [DATABASE_MIGRATIONS[0]])
    const v1Before = fixture.connection.database.prepare(
      'SELECT version, name, checksum, applied_at AS appliedAt FROM schema_migrations WHERE version = 1',
    ).get()
    migrateDatabase(fixture.connection, DATABASE_MIGRATIONS)
    expect(fixture.connection.database.prepare(
      'SELECT version, name, checksum, applied_at AS appliedAt FROM schema_migrations WHERE version = 1',
    ).get()).toEqual(v1Before)
    expect(fixture.connection.database.prepare(
      'SELECT version, name FROM schema_migrations ORDER BY version',
    ).all()).toEqual([
      { version: 1, name: 'initial_schema' },
      { version: 2, name: 'legacy_migration_completion' },
      { version: 3, name: 'chapter_analysis_state' },
      { version: 4, name: 'chapter_hidden_choices' },
      { version: 5, name: 'update_check_on_startup' },
      { version: 6, name: 'shelf_pagination_indexes' },
      { version: 7, name: 'book_preferences_overrides' },
      { version: 8, name: 'language_preference' },
    ])
  })

  it('v2 升级只新增分析状态，原事实与迁移应用记录保持不变且可重入', () => {
    const fixture = createTestDatabase()
    fixtures.push(fixture)
    const db = fixture.connection.database
    migrateDatabase(fixture.connection, DATABASE_MIGRATIONS.slice(0, 2))
    insertBook(db)
    const books = db.prepare('SELECT * FROM books').all()
    const previous = db.prepare('SELECT * FROM schema_migrations ORDER BY version').all()
    migrateDatabase(fixture.connection, DATABASE_MIGRATIONS)
    expect(db.prepare('SELECT * FROM books').all()).toEqual(books)
    expect(db.prepare('SELECT * FROM schema_migrations WHERE version <= 2 ORDER BY version').all()).toEqual(previous)
    expect(db.prepare('SELECT * FROM chapter_analyses').all()).toEqual([])
    const upgraded = db.prepare('SELECT * FROM schema_migrations ORDER BY version').all()
    migrateDatabase(fixture.connection, DATABASE_MIGRATIONS)
    expect(db.prepare('SELECT * FROM schema_migrations ORDER BY version').all()).toEqual(upgraded)
  })

  it('v3 DDL 后失败也整体回滚，不损坏既有 v2 事实或原迁移记录', () => {
    const fixture = createTestDatabase()
    fixtures.push(fixture)
    const db = fixture.connection.database
    migrateDatabase(fixture.connection, DATABASE_MIGRATIONS.slice(0, 2))
    insertBook(db)
    const books = db.prepare('SELECT * FROM books').all()
    const migrations = db.prepare('SELECT * FROM schema_migrations ORDER BY version').all()
    expect(() => migrateDatabase(fixture.connection, [
      ...DATABASE_MIGRATIONS.slice(0, 2),
      { ...DATABASE_MIGRATIONS[2], sql: DATABASE_MIGRATIONS[2].sql + '\nDELETE FROM books; INVALID SQL;' },
    ])).toThrow()
    expect(db.prepare('SELECT * FROM books').all()).toEqual(books)
    expect(db.prepare('SELECT * FROM schema_migrations ORDER BY version').all()).toEqual(migrations)
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'chapter_analyses'").all()).toEqual([])
    migrateDatabase(fixture.connection, DATABASE_MIGRATIONS)
    expect(db.prepare('SELECT * FROM chapter_analyses').all()).toEqual([])
  })

  it('分析状态允许零章节但限制格式、摘要、代次、版本、数量及书籍外键', () => {
    const db = database()
    insertBook(db)
    const valid = ['book-1', 'txt', 'a'.repeat(64), 12, 1, '12345678-1234-4234-8234-123456789abc', 0, now] as const
    const insert = db.prepare('INSERT INTO chapter_analyses VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    insert.run(...valid)
    expect(db.prepare('SELECT chapter_count FROM chapter_analyses').get()).toEqual({ chapter_count: 0 })
    expect(() => insert.run(...valid)).toThrow()
    db.prepare('DELETE FROM chapter_analyses').run()
    const invalid: Array<[number, string | number]> = [
      [0, 'missing'], [1, 'epub'], [1, 'pdf'], [2, 'a'.repeat(63)], [2, 'G'.repeat(64)],
      [2, 'a'.repeat(64) + '\0trailing'], [3, -1], [3, 1.5], [4, 0], [4, 1.5], [5, 'x'.repeat(36)],
      [5, valid[5] + '\0trailing'],
      [5, '12345678-1234-4234-8234-123456789ABC'], [5, '12345678-1234-4234-8234-123456789ab-'],
      [6, -1], [6, 20001], [6, 0.5], [7, ''],
    ]
    for (const [index, value] of invalid) {
      const row: Array<string | number> = [...valid]
      row[index] = value
      expect(() => insert.run(...row), `column ${index}: ${String(value)}`).toThrow()
    }
    insert.run(...valid.slice(0, 6), 20000, now)
    db.prepare('UPDATE books SET deleted_at = ?').run(now)
    expect(db.prepare('SELECT count(*) AS count FROM chapter_analyses').get()).toEqual({ count: 1 })
    expect(() => db.prepare("UPDATE books SET format = 'epub'").run()).toThrow()
    db.prepare('DELETE FROM books').run()
    expect(db.prepare('SELECT * FROM chapter_analyses').all()).toEqual([])
    insertBook(db, 'book-2', 'b'.repeat(64))
    db.prepare("UPDATE books SET format = 'epub' WHERE id = 'book-2'").run()
    expect(() => insert.run('book-2', ...valid.slice(1))).toThrow()
  })

  it('迁移完成记录严格约束运行、快照、清单和迁移集摘要', () => {
    const db = database()
    const insert = db.prepare('INSERT INTO legacy_migration_completion VALUES (1, ?, ?, ?, ?, ?)')
    insert.run('a'.repeat(32), 'b'.repeat(64), 'c'.repeat(64), 'd'.repeat(64), now)
    expect(() => insert.run('e'.repeat(32), 'b'.repeat(64), 'c'.repeat(64), 'd'.repeat(64), now)).toThrow()
    db.prepare('DELETE FROM legacy_migration_completion').run()
    expect(() => insert.run('../escape', 'b'.repeat(64), 'c'.repeat(64), 'd'.repeat(64), now)).toThrow()
    expect(() => insert.run('a'.repeat(32), 'B'.repeat(64), 'c'.repeat(64), 'd'.repeat(64), now)).toThrow()
  })

  it('拒绝错误类型、枚举、摘要、Locator、比例和设置边界', () => {
    const db = database()
    expect(() => db.prepare("INSERT INTO books (id, format, title, imported_title, content_hash, original_file_name, content_length, imported_at) VALUES ('bad', 'mobi', '书', '书', ?, '书.mobi', 1, ?)").run('a'.repeat(64), now)).toThrow()
    expect(() => db.prepare("INSERT INTO books (id, format, title, imported_title, content_hash, original_file_name, content_length, imported_at) VALUES ('bad', 'txt', '书', '书', 'NOT-A-HASH', '书.txt', 1, ?)").run(now)).toThrow()
    insertBook(db)
    expect(() => db.prepare('INSERT INTO reading_progress VALUES (?, 1, ?, ?, ?, ?)').run('book-1', 'txt', '{bad json', 10, now)).toThrow()
    expect(() => db.prepare('INSERT INTO reading_progress VALUES (?, 1, ?, ?, ?, ?)').run('book-1', 'pdf', locator, 10, now)).toThrow()
    expect(() => db.prepare('INSERT INTO reading_progress VALUES (?, 1, ?, ?, ?, ?)').run('book-1', 'txt', '[]', 10, now)).toThrow()
    expect(() => db.prepare('INSERT INTO reading_progress VALUES (?, 1, ?, ?, ?, ?)').run('book-1', 'txt', locator, 101, now)).toThrow()
    expect(() => db.prepare('INSERT INTO reader_settings (id, schema_version, font_size, updated_at) VALUES (1, 1, 40, ?)').run(now)).toThrow()
    expect(() => db.prepare('INSERT INTO reading_sessions (id, book_id, started_at, last_activity_at, active_seconds) VALUES (?, ?, ?, ?, ?)').run('session-1', 'book-1', now, now, 'ten')).toThrow()
    for (const unsafePath of ['/cover.png', '\\cover.png', 'C:cover.png', '../cover.png', 'covers/../cover.png']) {
      expect(() => db.prepare('INSERT INTO assets (id, book_id, kind, relative_path, byte_length, created_at) VALUES (?, ?, ?, ?, 1, ?)').run(`asset-${unsafePath}`, 'book-1', 'cover', unsafePath, now)).toThrow()
    }
  })

  it('执行外键并在删除书籍时级联事实数据、保留导入结果', () => {
    const db = database()
    insertBook(db)
    expect(() => db.prepare('INSERT INTO reading_progress VALUES (?, 1, ?, ?, 0, NULL)').run('missing', 'txt', locator)).toThrow()

    db.prepare('INSERT INTO reading_progress VALUES (?, 1, ?, ?, 0, ?)').run('book-1', 'txt', locator, now)
    db.prepare('INSERT INTO chapters (id, book_id, title, level, sort_order, locator_schema_version, locator_format, start_locator_json, rule_version) VALUES (?, ?, ?, 0, 0, 1, ?, ?, 1)').run('chapter-1', 'book-1', '第一章', 'txt', locator)
    db.prepare('INSERT INTO annotations (id, book_id, kind, chapter_id, locator_schema_version, locator_format, start_locator_json, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)').run('mark-1', 'book-1', 'bookmark', 'chapter-1', 'txt', locator, now, now)
    db.prepare('INSERT INTO tags VALUES (?, ?, ?, ?)').run('tag-1', '小说', now, now)
    db.prepare('INSERT INTO book_tags VALUES (?, ?, ?)').run('book-1', 'tag-1', now)
    db.prepare('INSERT INTO assets (id, book_id, kind, relative_path, byte_length, created_at) VALUES (?, ?, ?, ?, 1, ?)').run('asset-1', 'book-1', 'cover', 'covers/cover.png', now)
    db.prepare('UPDATE books SET cover_asset_id = ? WHERE id = ?').run('asset-1', 'book-1')
    db.prepare('DELETE FROM assets WHERE id = ?').run('asset-1')
    expect(db.prepare('SELECT cover_asset_id FROM books WHERE id = ?').get('book-1')).toEqual({ cover_asset_id: null })
    db.prepare('INSERT INTO assets (id, book_id, kind, relative_path, byte_length, created_at) VALUES (?, ?, ?, ?, 1, ?)').run('asset-2', 'book-1', 'cover', 'covers/cover-2.png', now)
    db.prepare('UPDATE books SET cover_asset_id = ? WHERE id = ?').run('asset-2', 'book-1')
    db.prepare('INSERT INTO reading_sessions (id, book_id, started_at, last_activity_at) VALUES (?, ?, ?, ?)').run('session-1', 'book-1', now, now)
    db.prepare('INSERT INTO import_jobs VALUES (?, ?, 1, 1, ?, ?, ?, NULL)').run('job-1', 'completed', now, now, now)
    db.prepare('INSERT INTO import_items (id, job_id, item_index, source_name, state, book_id, created_at, updated_at) VALUES (?, ?, 0, ?, ?, ?, ?, ?)').run('item-1', 'job-1', '长夜.txt', 'success', 'book-1', now, now)

    db.prepare('DELETE FROM books WHERE id = ?').run('book-1')
    for (const table of ['reading_progress', 'chapters', 'annotations', 'book_tags', 'assets', 'reading_sessions']) {
      expect(db.prepare(`SELECT count(*) AS count FROM ${table}`).get()).toMatchObject({ count: 0 })
    }
    expect(db.prepare('SELECT book_id FROM import_items WHERE id = ?').get('item-1')).toEqual({ book_id: null })
    expect(db.prepare('SELECT count(*) AS count FROM tags').get()).toMatchObject({ count: 1 })
  })

  it('在数据库层保证内容摘要、标签、关联、章节顺序和书签位置唯一', () => {
    const db = database()
    insertBook(db)
    expect(() => insertBook(db, 'book-2')).toThrow()

    db.prepare('INSERT INTO tags VALUES (?, ?, ?, ?)').run('tag-1', '小说', now, now)
    expect(() => db.prepare('INSERT INTO tags VALUES (?, ?, ?, ?)').run('tag-2', '小说', now, now)).toThrow()
    db.prepare('INSERT INTO book_tags VALUES (?, ?, ?)').run('book-1', 'tag-1', now)
    expect(() => db.prepare('INSERT INTO book_tags VALUES (?, ?, ?)').run('book-1', 'tag-1', now)).toThrow()

    db.prepare('INSERT INTO chapters (id, book_id, title, level, sort_order, locator_schema_version, locator_format, start_locator_json, rule_version) VALUES (?, ?, ?, 0, 0, 1, ?, ?, 1)').run('chapter-1', 'book-1', '第一章', 'txt', locator)
    expect(() => db.prepare('INSERT INTO chapters (id, book_id, title, level, sort_order, locator_schema_version, locator_format, start_locator_json, rule_version) VALUES (?, ?, ?, 0, 0, 1, ?, ?, 1)').run('chapter-2', 'book-1', '重复顺序', 'txt', locator)).toThrow()

    const addBookmark = db.prepare('INSERT INTO annotations (id, book_id, kind, locator_schema_version, locator_format, start_locator_json, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?)')
    addBookmark.run('mark-1', 'book-1', 'bookmark', 'txt', locator, now, now)
    expect(() => addBookmark.run('mark-2', 'book-1', 'bookmark', 'txt', locator, now, now)).toThrow()
    const samePositionWithDifferentJson = '{ "quote": { "exact": "不同摘录" }, "offset": 0, "format": "txt", "schemaVersion": 1 }'
    expect(() => addBookmark.run('mark-3', 'book-1', 'bookmark', 'txt', samePositionWithDifferentJson, now, now)).toThrow()
  })

  it('拒绝跨书章节父子关系和跨书批注章节引用', () => {
    const db = database()
    insertBook(db)
    insertBook(db, 'book-2', 'b'.repeat(64))
    const addChapter = db.prepare('INSERT INTO chapters (id, book_id, parent_id, title, level, sort_order, locator_schema_version, locator_format, start_locator_json, rule_version) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, 1)')
    addChapter.run('chapter-1', 'book-1', null, '第一章', 0, 0, 'txt', locator)
    expect(() => addChapter.run('chapter-2', 'book-2', 'chapter-1', '错误子章', 1, 0, 'txt', locator)).toThrow()
    expect(() => db.prepare('INSERT INTO annotations (id, book_id, kind, chapter_id, locator_schema_version, locator_format, start_locator_json, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)').run('mark-1', 'book-2', 'bookmark', 'chapter-1', 'txt', locator, now, now)).toThrow()

    db.prepare('INSERT INTO assets (id, book_id, kind, relative_path, byte_length, created_at) VALUES (?, ?, ?, ?, 1, ?)').run('asset-1', 'book-1', 'cover', 'cover.png', now)
    expect(() => db.prepare('UPDATE books SET cover_asset_id = ? WHERE id = ?').run('asset-1', 'book-2')).toThrow()
    expect(() => db.prepare(`INSERT INTO books (
      id, format, title, imported_title, content_hash, original_file_name, content_length, cover_asset_id, imported_at
    ) VALUES ('book-3', 'txt', '第三本', '第三本', ?, '第三本.txt', 1, 'asset-1', ?)`)
      .run('c'.repeat(64), now)).toThrow()
    db.prepare('UPDATE books SET cover_asset_id = ? WHERE id = ?').run('asset-1', 'book-1')
    expect(() => db.prepare("UPDATE assets SET kind = 'resource' WHERE id = 'asset-1'").run()).toThrow()
    expect(() => db.prepare("UPDATE assets SET book_id = 'book-2' WHERE id = 'asset-1'").run()).toThrow()

    db.prepare('INSERT INTO annotations (id, book_id, kind, chapter_id, locator_schema_version, locator_format, start_locator_json, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)').run('mark-2', 'book-1', 'bookmark', 'chapter-1', 'txt', locator, now, now)
    db.prepare('DELETE FROM chapters WHERE id = ?').run('chapter-1')
    expect(db.prepare('SELECT book_id, chapter_id FROM annotations WHERE id = ?').get('mark-2')).toEqual({ book_id: 'book-1', chapter_id: null })
  })

  it('保证所属书籍与 Locator 格式一致，且更新不能绕过', () => {
    const db = database()
    insertBook(db)
    expect(() => db.prepare('INSERT INTO reading_progress VALUES (?, 1, ?, ?, 0, ?)').run('book-1', 'pdf', JSON.stringify({ schemaVersion: 1, format: 'pdf', pageIndex: 0 }), now)).toThrow()
    db.prepare('INSERT INTO reading_progress VALUES (?, 1, ?, ?, 0, ?)').run('book-1', 'txt', locator, now)
    expect(() => db.prepare("UPDATE reading_progress SET locator_format = 'pdf', locator_json = ? WHERE book_id = 'book-1'").run(JSON.stringify({ schemaVersion: 1, format: 'pdf', pageIndex: 0 }))).toThrow()
    expect(() => db.prepare("UPDATE books SET format = 'pdf' WHERE id = 'book-1'").run()).toThrow()
  })

  it('软删除不级联，删除标签只清理关联，删除父章节级联子树但保留批注', () => {
    const db = database()
    insertBook(db)
    db.prepare('INSERT INTO reading_progress VALUES (?, 1, ?, ?, 0, ?)').run('book-1', 'txt', locator, now)
    db.prepare('INSERT INTO tags VALUES (?, ?, ?, ?)').run('tag-1', '小说', now, now)
    db.prepare('INSERT INTO book_tags VALUES (?, ?, ?)').run('book-1', 'tag-1', now)
    const addChapter = db.prepare('INSERT INTO chapters (id, book_id, parent_id, title, level, sort_order, locator_schema_version, locator_format, start_locator_json, rule_version) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, 1)')
    addChapter.run('parent', 'book-1', null, '第一卷', 0, 0, 'txt', locator)
    addChapter.run('child', 'book-1', 'parent', '第一章', 1, 1, 'txt', locator)
    db.prepare('INSERT INTO annotations (id, book_id, kind, chapter_id, locator_schema_version, locator_format, start_locator_json, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)').run('mark-1', 'book-1', 'bookmark', 'child', 'txt', locator, now, now)

    db.prepare('UPDATE books SET deleted_at = ? WHERE id = ?').run(now, 'book-1')
    expect(db.prepare('SELECT count(*) AS count FROM reading_progress').get()).toMatchObject({ count: 1 })
    expect(db.prepare('SELECT count(*) AS count FROM annotations').get()).toMatchObject({ count: 1 })
    db.prepare('DELETE FROM tags WHERE id = ?').run('tag-1')
    expect(db.prepare('SELECT count(*) AS count FROM books').get()).toMatchObject({ count: 1 })
    expect(db.prepare('SELECT count(*) AS count FROM book_tags').get()).toMatchObject({ count: 0 })
    db.prepare('DELETE FROM chapters WHERE id = ?').run('parent')
    expect(db.prepare('SELECT count(*) AS count FROM chapters').get()).toMatchObject({ count: 0 })
    expect(db.prepare('SELECT chapter_id FROM annotations WHERE id = ?').get('mark-1')).toEqual({ chapter_id: null })
  })

  it('核心列表查询使用对应复合索引', () => {
    const db = database()
    const plan = (sql: string) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>).map(({ detail }) => detail).join('\n')
    expect(plan('SELECT * FROM books WHERE deleted_at IS NULL ORDER BY last_read_at DESC, imported_at DESC, id')).toContain('books_library_order_idx')
    expect(plan('SELECT * FROM books WHERE deleted_at IS NULL ORDER BY imported_at DESC, id')).toContain('books_imported_order_idx')
    expect(plan('SELECT * FROM books WHERE deleted_at IS NULL ORDER BY author COLLATE NOCASE, id')).toContain('books_author_order_idx')
    expect(plan("SELECT * FROM chapters WHERE book_id = 'book-1' AND hidden = 0 ORDER BY sort_order")).toContain('chapters_book_order_idx')
    expect(plan("SELECT * FROM annotations WHERE book_id = 'book-1' AND kind = 'bookmark' ORDER BY created_at DESC, id")).toContain('annotations_book_kind_order_idx')
    expect(plan("SELECT * FROM import_items WHERE job_id = 'job-1' AND state = 'queued' ORDER BY item_index")).toContain('import_items_job_state_idx')
  })
})
