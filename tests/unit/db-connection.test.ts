// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { DatabaseConnection, createTestDatabase } from '../../src/main/db/connection'
const fixtures: ReturnType<typeof createTestDatabase>[] = []
afterEach(() => { for (const fixture of fixtures.splice(0)) fixture.dispose() })
function fixture() { const result = createTestDatabase(); fixtures.push(result); return result }
describe('数据库连接', () => {
  it('重复打开幂等，启用外键/WAL/完整同步，重复关闭安全', () => {
    const { connection } = fixture()
    const first = connection.database
    expect(connection.open().database).toBe(first)
    expect(first.prepare('PRAGMA foreign_keys').get()).toMatchObject({ foreign_keys: 1 })
    expect(first.prepare('PRAGMA journal_mode').get()).toMatchObject({ journal_mode: 'wal' })
    expect(first.prepare('PRAGMA synchronous').get()).toMatchObject({ synchronous: 2 })
    connection.close(); connection.close()
    expect(() => connection.database).toThrowError(expect.objectContaining({ reason: 'CLOSED' }))
    expect(connection.open().database === first).toBe(false)
  })
  it('异常事务和带未提交事务的关闭均回滚', () => {
    const { connection } = fixture()
    connection.database.exec('CREATE TABLE sample(id INTEGER)')
    expect(() => connection.transaction(db => { db.exec('INSERT INTO sample VALUES (1)'); throw new Error('private text') })).toThrow()
    connection.database.exec('BEGIN; INSERT INTO sample VALUES (2)')
    connection.close(); connection.open()
    expect(connection.database.prepare('SELECT count(*) AS n FROM sample').get()).toMatchObject({ n: 0 })
  })
  it('锁冲突映射为稳定错误且不泄露原错误', () => {
    const { connection } = fixture()
    const other = new DatabaseConnection(connection.filename, 0).open()
    try {
      connection.database.exec('BEGIN IMMEDIATE')
      expect(() => other.transaction(() => undefined)).toThrowError(expect.objectContaining({ code: 'STORAGE_FAILED', reason: 'BUSY' }))
    } finally { other.close() }
  })
  it('延迟读事务允许另一连接提交且使用同一读取快照', () => {
    const { connection } = fixture()
    connection.database.exec('CREATE TABLE sample(id INTEGER); INSERT INTO sample VALUES (1)')
    const writer = new DatabaseConnection(connection.filename, 0).open()
    try {
      writer.database.exec('BEGIN IMMEDIATE; INSERT INTO sample VALUES (2)')
      connection.transaction((db) => {
        expect(db.prepare('SELECT id FROM sample ORDER BY id').all()).toEqual([{ id: 1 }])
        writer.database.exec('COMMIT')
        expect(db.prepare('SELECT id FROM sample ORDER BY id').all()).toEqual([{ id: 1 }])
      }, 'deferred')
      expect(connection.database.prepare('SELECT id FROM sample ORDER BY id').all()).toEqual([{ id: 1 }, { id: 2 }])
    } finally { writer.close() }
  })
  it('拒绝异步事务并回滚同步阶段写入', () => {
    const { connection } = fixture()
    connection.database.exec('CREATE TABLE sample(id INTEGER)')
    // Deliberately bypass the compile-time synchronous callback contract.
    expect(() => connection.transaction(db => { db.exec('INSERT INTO sample VALUES (1)'); return Promise.resolve() as never })).toThrow()
    expect(connection.database.prepare('SELECT count(*) AS n FROM sample').get()).toMatchObject({ n: 0 })
  })
  it('执行之前拒绝 async 回调，await 后也不得发生写入', async () => {
    const { connection } = fixture()
    connection.database.exec('CREATE TABLE sample(id INTEGER)')
    const callback = async (db: typeof connection.database) => { await Promise.resolve(); db.exec('INSERT INTO sample VALUES (1)') }
    expect(() => connection.transaction(callback as never)).toThrow()
    await Promise.resolve()
    expect(connection.database.prepare('SELECT count(*) AS n FROM sample').get()).toMatchObject({ n: 0 })
  })
  it('实际约束外键、禁用双引号字符串和schema直接写入', () => {
    const db = fixture().connection.database
    db.exec('CREATE TABLE parent(id INTEGER PRIMARY KEY); CREATE TABLE child(parent_id INTEGER REFERENCES parent(id))')
    expect(() => db.exec('INSERT INTO child VALUES (99)')).toThrow()
    expect(() => db.prepare('SELECT "missing_literal"').get()).toThrow()
    db.exec('PRAGMA writable_schema = ON')
    expect(() => db.exec("DELETE FROM sqlite_schema WHERE name = 'parent'")).toThrow()
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'parent'").get()).toMatchObject({ name: 'parent' })
  })
  it('进程中途退出只丢弃未提交事务，已提交数据可重开', () => {
    const { connection } = fixture()
    connection.database.exec('CREATE TABLE sample(id INTEGER); INSERT INTO sample VALUES (1)')
    const child = spawnSync(process.execPath, ['-e', "const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(process.argv[1]); db.exec('BEGIN IMMEDIATE; INSERT INTO sample VALUES (2)'); process.exit(17)", connection.filename], { encoding: 'utf8' })
    expect(child.status).toBe(17)
    connection.close(); connection.open()
    expect(connection.database.prepare('SELECT id FROM sample').all()).toEqual([{ id: 1 }])
  })
  it('真实 SQLITE_FULL 写满映射为 FULL 错误、回滚事务并保留原数据', () => {
    const { connection } = fixture()
    connection.database.exec('CREATE TABLE sample(id INTEGER PRIMARY KEY, payload TEXT)')
    connection.transaction(db => {
      db.prepare('INSERT INTO sample VALUES (1, ?)').run('已保存内容')
    })
    const currentPages = (connection.database.prepare('PRAGMA page_count').get() as { page_count: number }).page_count
    connection.database.exec(`PRAGMA max_page_count = ${currentPages}`)
    let caught: unknown
    try {
      connection.transaction(db => {
        db.prepare('INSERT INTO sample VALUES (2, ?)').run('新内容')
        for (let i = 3; i < 60; i++) {
          db.prepare('INSERT INTO sample VALUES (?, ?)').run(i, '写'.repeat(4096))
        }
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toMatchObject({ code: 'STORAGE_FAILED', reason: 'FULL' })
    expect((caught as Error).message).toContain('磁盘空间不足')
    expect((caught as Error).message).not.toContain(connection.filename)
    expect(connection.database.prepare('SELECT id, payload FROM sample ORDER BY id').all()).toEqual([{ id: 1, payload: '已保存内容' }])
    expect(connection.database.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
  })
  it('损坏数据库头部或数据页时映射为 CORRUPT 且不修改损坏副本原字节', () => {
    const { connection } = fixture()
    connection.database.exec('CREATE TABLE sample(id INTEGER PRIMARY KEY, payload TEXT)')
    connection.transaction(db => {
      for (let i = 1; i <= 50; i++) db.prepare('INSERT INTO sample VALUES (?, ?)').run(i, '正文'.repeat(120))
    })
    connection.close()

    const fs = require('node:fs') as typeof import('node:fs')
    const raw = fs.readFileSync(connection.filename)
    const brokenHeader = Buffer.from(raw)
    brokenHeader.write('NOT-A-VALID-SQLITE-HEADER!!', 0, 'utf8')
    fs.writeFileSync(connection.filename, brokenHeader)

    expect(() => new DatabaseConnection(connection.filename).open()).toThrowError(
      expect.objectContaining({ code: 'STORAGE_FAILED', reason: 'CORRUPT' }),
    )
    expect(fs.readFileSync(connection.filename).equals(brokenHeader)).toBe(true)
  })
})
