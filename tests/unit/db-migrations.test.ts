// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest'
import { createTestDatabase } from '../../src/main/db/connection'
import { migrateDatabase, type SchemaMigration } from '../../src/main/db/migrations'
const fixtures: ReturnType<typeof createTestDatabase>[] = []
afterEach(() => { for (const fixture of fixtures.splice(0)) fixture.dispose() })
function fixture() { const value = createTestDatabase(); fixtures.push(value); return value.connection }
const first: SchemaMigration = { version: 1, name: 'first', sql: 'CREATE TABLE sample(id INTEGER PRIMARY KEY); INSERT INTO sample VALUES (7)' }
describe('schema迁移', () => {
  it('首次成功，重入保持数据与原始应用时间', () => {
    const connection = fixture()
    migrateDatabase(connection, [first])
    const before = connection.database.prepare('SELECT * FROM schema_migrations').all()
    migrateDatabase(connection, [first])
    expect(connection.database.prepare('SELECT * FROM schema_migrations').all()).toEqual(before)
    expect(connection.database.prepare('SELECT * FROM sample').all()).toEqual([{ id: 7 }])
  })
  it('中途失败回滚本批次DDL与登记，修复后可重试', () => {
    const connection = fixture()
    const broken = { version: 2, name: 'broken', sql: 'CREATE TABLE partial(id INTEGER); INSERT INTO missing VALUES (1)' }
    expect(() => migrateDatabase(connection, [first, broken])).toThrow()
    expect(connection.database.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all()).toEqual([])
    migrateDatabase(connection, [first, { ...broken, sql: 'CREATE TABLE partial(id INTEGER)' }])
    expect(connection.database.prepare('SELECT count(*) AS n FROM schema_migrations').get()).toMatchObject({ n: 2 })
  })
  it('已有版本不受后续失败影响', () => {
    const connection = fixture()
    migrateDatabase(connection, [first])
    expect(() => migrateDatabase(connection, [first, { version: 2, name: 'bad', sql: 'DROP TABLE sample; BAD SQL' }])).toThrow()
    expect(connection.database.prepare('SELECT * FROM sample').all()).toEqual([{ id: 7 }])
  })
  it('拒绝内容变更、未来版本、非连续序列及缺口登记', () => {
    const connection = fixture()
    migrateDatabase(connection, [first])
    expect(() => migrateDatabase(connection, [{ ...first, sql: 'SELECT 1' }])).toThrow()
    expect(() => migrateDatabase(connection, [])).toThrow()
    expect(() => migrateDatabase(connection, [{ ...first, version: 2 }])).toThrow()
    connection.database.exec('UPDATE schema_migrations SET version = 2')
    expect(() => migrateDatabase(connection, [first])).toThrow()
  })
})
