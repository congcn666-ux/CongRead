// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DatabaseConnection } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { BookImportService } from '../../src/main/services/book-import-service'

const tempDirs: string[] = []
afterEach(async () => {
  while (tempDirs.length) await rm(tempDirs.pop()!, { recursive: true, force: true })
})

describe('Q04-02 多表事务中途进程中断后重启无半条记录', () => {
  it('子进程在插入书籍与关联进度/标签/批注的事务中途退出，重开后原子回滚且无半条记录', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'congread-tx-crash-'))
    tempDirs.push(root)
    const userData = path.join(root, 'profile')
    const dbPath = path.join(userData, 'congread.sqlite')
    const source = path.join(root, '既有书籍.txt')
    await writeFile(source, '第一章 起点\n稳定的初始正文内容。', 'utf8')

    let conn = new DatabaseConnection(dbPath).open()
    let baselineBookId = ''
    try {
      const ctx = createSqliteRepositoryContext(conn)
      const service = new BookImportService(userData, ctx.library)
      const book = await service.import(source)
      baselineBookId = book.id
      await ctx.library.updateProgress(book.id, 5)
    } finally {
      conn.close()
    }

    // Spawn a real Node child that starts an IMMEDIATE multi-table transaction and crashes mid-flight.
    const crashScript = `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(process.argv[1]);
      db.exec('PRAGMA foreign_keys = ON; BEGIN IMMEDIATE');
      const now = new Date().toISOString();
      const id = '22222222-2222-4222-8222-222222222222';
      db.prepare(\`INSERT INTO books (
        id, format, title, author, description, imported_title, imported_author, imported_description,
        content_hash, source_encoding, original_file_name, original_path, content_length,
        cover_asset_id, status, imported_at, last_read_at, deleted_at
      ) VALUES (?, 'txt', '半条书籍', NULL, NULL, '半条书籍', NULL, NULL, ?, 'utf-8', 'half.txt', NULL, 12, NULL, 'unread', ?, NULL, NULL)\`)
        .run(id, 'a'.repeat(64), now);
      db.prepare(\`INSERT INTO reading_progress (book_id, locator_schema_version, locator_format, locator_json, percentage, updated_at)
        VALUES (?, 1, 'txt', '{"schemaVersion":1,"format":"txt","offset":3}', 25, ?)\`).run(id, now);
      db.prepare("INSERT INTO tags (id, name, created_at, updated_at) VALUES ('tag-half', '中断标签', ?, ?)").run(now, now);
      db.prepare("INSERT INTO book_tags (book_id, tag_id, created_at) VALUES (?, 'tag-half', ?)").run(id, now);
      // Crash before COMMIT!
      process.exit(19);
    `
    const child = spawnSync(process.execPath, ['-e', crashScript, dbPath], { encoding: 'utf8', windowsHide: true })
    expect(child.status).toBe(19)

    conn = new DatabaseConnection(dbPath).open()
    try {
      const ctx = createSqliteRepositoryContext(conn)
      const books = await ctx.library.list()
      expect(books).toHaveLength(1)
      expect(books[0]!.id).toBe(baselineBookId)
      expect(books[0]!.progress.anchorOffset).toBe(5)
      expect(conn.database.prepare("SELECT count(*) AS n FROM books WHERE id = '22222222-2222-4222-8222-222222222222'").get()).toEqual({ n: 0 })
      expect(conn.database.prepare("SELECT count(*) AS n FROM reading_progress WHERE book_id = '22222222-2222-4222-8222-222222222222'").get()).toEqual({ n: 0 })
      expect(conn.database.prepare("SELECT count(*) AS n FROM tags WHERE id = 'tag-half'").get()).toEqual({ n: 0 })
      expect(conn.database.prepare("SELECT count(*) AS n FROM book_tags WHERE tag_id = 'tag-half'").get()).toEqual({ n: 0 })
      expect(conn.database.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
      expect(conn.database.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      expect(await readFile(source, 'utf8')).toBe('第一章 起点\n稳定的初始正文内容。')
    } finally {
      conn.close()
    }
  })
})
