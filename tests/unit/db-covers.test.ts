// @vitest-environment node
import { afterEach, expect, it } from 'vitest'
import { createTestDatabase, StorageError } from '../../src/main/db/connection'
import { coverPaths, SqliteCovers, type CoverPair } from '../../src/main/db/covers'
import { migrateDatabase } from '../../src/main/db/migrations'
import { DATABASE_MIGRATIONS } from '../../src/main/db/schema'

const now = '2026-09-05T00:00:00.000Z'
const fixtures: ReturnType<typeof createTestDatabase>[] = []
const first: CoverPair = {
  id: '11111111-1111-4111-8111-111111111111',
  mediaType: 'image/png',
  original: { bytes: 100, hash: 'a'.repeat(64) },
  thumbnail: { bytes: 50, hash: 'b'.repeat(64) },
}
const second: CoverPair = {
  id: '22222222-2222-4222-8222-222222222222',
  mediaType: 'image/jpeg',
  original: { bytes: 102, hash: 'c'.repeat(64) },
  thumbnail: { bytes: 52, hash: 'd'.repeat(64) },
}
const metadata = { title: '改名', author: '作者', description: '简介' }

afterEach(() => { for (const fixture of fixtures.splice(0)) fixture.dispose() })

function setup() {
  const fixture = createTestDatabase()
  fixtures.push(fixture)
  const { connection } = fixture
  migrateDatabase(connection, DATABASE_MIGRATIONS)
  const db = connection.database
  const insert = db.prepare(`INSERT INTO books
    (id, format, title, imported_title, content_hash, original_file_name, content_length, imported_at)
    VALUES (?, 'txt', '导入书名', '导入书名', ?, '书.txt', 12, ?)`)
  insert.run('book-1', '1'.repeat(64), now)
  insert.run('book-2', '2'.repeat(64), now)
  const covers = new SqliteCovers(connection, () => now)
  const assets = () => db.prepare('SELECT * FROM assets ORDER BY id').all()
  const book = () => db.prepare('SELECT title, author, description, imported_title, cover_asset_id FROM books WHERE id = ?').get('book-1')
  return { connection, covers, db, assets, book }
}

it('保存原始封面与 PNG 缩略图，同事务更新元数据并在重开后可读取', () => {
  const { connection, covers, assets, book } = setup()
  expect(covers.current('book-1')).toBeNull()
  expect(covers.replace('book-1', second, metadata)).toBeNull()
  expect(book()).toEqual({ ...metadata, imported_title: '导入书名', cover_asset_id: second.id })
  expect(assets()).toEqual([
    { id: second.id, book_id: 'book-1', kind: 'cover', relative_path: `covers/${second.id}.jpg`,
      media_type: 'image/jpeg', byte_length: second.original.bytes, content_hash: second.original.hash, created_at: now },
    { id: `${second.id}-thumb`, book_id: 'book-1', kind: 'thumbnail', relative_path: `covers/${second.id}-thumb.png`,
      media_type: 'image/png', byte_length: second.thumbnail.bytes, content_hash: second.thumbnail.hash, created_at: now },
  ])
  connection.close()
  connection.open()
  expect(covers.current('book-1')).toEqual(second)
})

it('替换与清除只收回旧自定义资产，保留同书其他资源和另一书的封面', () => {
  const { covers, db, assets, book } = setup()
  const seed = db.prepare(`INSERT INTO assets (id, book_id, kind, relative_path, byte_length, created_at)
    VALUES (?, ?, ?, ?, 10, ?)`)
  seed.run('imported-cover', 'book-1', 'cover', 'imported/cover.png', now)
  seed.run('resource', 'book-1', 'resource', 'imported/chapter.png', now)
  db.prepare('UPDATE books SET cover_asset_id = ? WHERE id = ?').run('imported-cover', 'book-1')
  expect(covers.current('book-1')).toBeNull()
  const other = { ...first, id: '33333333-3333-4333-8333-333333333333' }
  covers.replace('book-2', other)
  expect(covers.replace('book-1', first)).toBeNull()
  expect(covers.replace('book-1', second)).toEqual(first)
  expect(assets().map(row => row.id)).toEqual([second.id, `${second.id}-thumb`, other.id, `${other.id}-thumb`, 'imported-cover', 'resource'])
  expect(covers.replace('book-1', null)).toEqual(second)
  expect(covers.current('book-1')).toBeNull()
  expect(book()).toMatchObject({ title: '导入书名', cover_asset_id: null })
  expect(covers.current('book-2')).toEqual(other)
  expect(assets().map(row => row.id)).toEqual([other.id, `${other.id}-thumb`, 'imported-cover', 'resource'])
})

it('旧缩略图删除失败时一起回滚资产和元数据，解除故障后能重试', () => {
  const { covers, db, assets, book } = setup()
  covers.replace('book-1', first)
  const previous = assets()
  db.exec(`CREATE TRIGGER fail_thumbnail_remove BEFORE DELETE ON assets WHEN OLD.kind = 'thumbnail'
    BEGIN SELECT RAISE(ABORT, '故障注入'); END`)
  expect(() => covers.replace('book-1', second, metadata)).toThrow(StorageError)
  expect(covers.current('book-1')).toEqual(first)
  expect(assets()).toEqual(previous)
  expect(book()).toMatchObject({ title: '导入书名', cover_asset_id: first.id })

  db.exec('DROP TRIGGER fail_thumbnail_remove')
  expect(covers.replace('book-1', second, metadata)).toEqual(first)
  expect(covers.current('book-1')).toEqual(second)
  expect(book()).toMatchObject({ ...metadata, cover_asset_id: second.id })
})

it('缩略图写入被跳过时回滚原图，禁止产生半个封面', () => {
  const { covers, db, assets, book } = setup()
  db.exec(`CREATE TRIGGER skip_thumbnail_insert BEFORE INSERT ON assets WHEN NEW.kind = 'thumbnail'
    BEGIN SELECT RAISE(IGNORE); END`)
  expect(() => covers.replace('book-1', first, metadata)).toThrow(StorageError)
  expect(assets()).toEqual([])
  expect(book()).toMatchObject({ title: '导入书名', cover_asset_id: null })
})

it('拒绝不存在或已删除的书和无效资产，保留原有封面', () => {
  const { covers, db, assets } = setup()
  covers.replace('book-1', first)
  const previous = assets()
  expect(() => coverPaths({ ...second, id: '../外部文件' })).toThrow(expect.objectContaining({ code: 'INVALID_REQUEST' }))
  expect(() => covers.replace('book-1', first)).toThrow(expect.objectContaining({ code: 'INVALID_REQUEST' }))
  expect(() => covers.replace('book-1', { ...second, original: { bytes: 0, hash: 'a'.repeat(64) } }))
    .toThrow(expect.objectContaining({ code: 'INVALID_REQUEST' }))
  expect(() => covers.replace('missing', second)).toThrow(expect.objectContaining({ code: 'BOOK_NOT_FOUND' }))
  db.prepare('UPDATE books SET deleted_at = ? WHERE id = ?').run(now, 'book-1')
  expect(() => covers.current('book-1')).toThrow(expect.objectContaining({ code: 'BOOK_NOT_FOUND' }))
  expect(() => covers.replace('book-1', null)).toThrow(expect.objectContaining({ code: 'BOOK_NOT_FOUND' }))
  expect(assets()).toEqual(previous)
})

it('受控缩略图若指向另一书即拒绝更新，防止清除跨书资产', () => {
  const { covers, db, assets } = setup()
  covers.replace('book-1', first)
  db.prepare('UPDATE assets SET book_id = ? WHERE id = ?').run('book-2', `${first.id}-thumb`)
  const previous = assets()
  expect(() => covers.current('book-1')).toThrow(expect.objectContaining({ reason: 'CORRUPT' }))
  expect(() => covers.replace('book-1', second)).toThrow(expect.objectContaining({ reason: 'CORRUPT' }))
  expect(assets()).toEqual(previous)
})
