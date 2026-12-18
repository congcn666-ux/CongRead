// @vitest-environment node
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DatabaseConnection } from '../../src/main/db/connection'
import { createSqliteRepositoryContext, type SqliteRepositoryContext } from '../../src/main/db/repositories'
import { BookImportService } from '../../src/main/services/book-import-service'

describe('BookImportService 与 SQLite Repository 组合', () => {
  let root: string
  let userDataPath: string
  let sourcePath: string
  let connection: DatabaseConnection
  let context: SqliteRepositoryContext
  let service: BookImportService

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'congread-sqlite-import-'))
    userDataPath = path.join(root, 'user-data')
    sourcePath = path.join(root, '山海.txt')
    connection = new DatabaseConnection(path.join(root, 'explicit-test.sqlite')).open()
    context = createSqliteRepositoryContext(connection, () => '2026-09-05T08:00:00.000Z')
    service = new BookImportService(userDataPath, context.library)
  })

  afterEach(async () => {
    context.close()
    await rm(root, { recursive: true, force: true })
  })

  it('导入后数据库与内部正文一致，重复摘要返回稳定错误且不留额外目录', async () => {
    await writeFile(sourcePath, '山川\n\n湖海', 'utf8')
    const book = await service.import(sourcePath)
    expect((await context.library.get(book.id)).contentHash).toBe(book.contentHash)
    expect((await context.books.get(book.id)).progress?.locator).toEqual({ schemaVersion: 1, format: 'txt', offset: 0 })
    expect(await readFile(path.join(userDataPath, 'books', book.id, 'content.txt'), 'utf8')).toBe('山川\n\n湖海')
    expect(await readFile(path.join(userDataPath, 'books', book.id, 'source.bin'), 'utf8')).toBe('山川\n\n湖海')

    const duplicatePath = path.join(root, '不同名称.txt')
    await writeFile(duplicatePath, '山川\n\n湖海', 'utf8')
    await expect(service.import(duplicatePath)).rejects.toMatchObject({ code: 'DUPLICATE_BOOK' })
    expect(await readdir(path.join(userDataPath, 'books'))).toEqual([book.id])
    expect(await context.library.list()).toHaveLength(1)
  })

  it('数据库新增故障会回滚记录并清理已改名的书籍目录', async () => {
    await writeFile(sourcePath, '事务失败样本', 'utf8')
    connection.database.exec(`CREATE TRIGGER fail_initial_progress BEFORE INSERT ON reading_progress
      BEGIN SELECT RAISE(ABORT, 'injected initial progress failure'); END`)
    await expect(service.import(sourcePath)).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    expect(connection.database.prepare('SELECT count(*) AS count FROM books').get()).toEqual({ count: 0 })
    expect(await readdir(path.join(userDataPath, 'books'))).toEqual([])
    expect(await readFile(sourcePath, 'utf8')).toBe('事务失败样本')
  })

  it('普通删除仅设置删除时间，重复操作不覆盖时间，保留内部文件和进度', async () => {
    await writeFile(sourcePath, '保留的正文')
    const book = await service.import(sourcePath)
    await context.library.updateProgress(book.id, 2)
    const before = await context.books.get(book.id)
    const directory = path.join(userDataPath, 'books', book.id)
    const files = await readdir(directory)
    const receipt = await service.delete(book.id)
    const deleted = await context.books.get(book.id, true)
    expect(deleted.book.deletedAt).toBeTruthy()
    expect(receipt).toEqual({ bookId: book.id, deletedAt: deleted.book.deletedAt })
    expect(deleted).toEqual({ ...before, book: { ...before.book, deletedAt: deleted.book.deletedAt } })
    expect(await context.library.list()).toEqual([])
    connection.database.exec(`CREATE TRIGGER prevent_repeat BEFORE UPDATE OF deleted_at ON books
      BEGIN SELECT RAISE(ABORT, 'repeated write'); END`)
    await expect(service.delete(book.id)).resolves.toEqual(receipt)
    expect(await context.books.get(book.id, true)).toEqual(deleted)
    expect(await readdir(directory)).toEqual(files)
    for (const file of [sourcePath, path.join(directory, 'source.bin'), path.join(directory, 'content.txt')]) {
      expect(await readFile(file, 'utf8')).toBe('保留的正文')
    }
  })

  it('软删除事务故障时数据库与正文保持可用', async () => {
    await writeFile(sourcePath, '删除回滚样本', 'utf8')
    const book = await service.import(sourcePath)
    connection.database.exec(`CREATE TRIGGER fail_book_delete AFTER UPDATE OF deleted_at ON books
      BEGIN SELECT RAISE(ABORT, 'injected book delete failure'); END`)
    await expect(service.delete(book.id)).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    expect((await context.library.get(book.id)).id).toBe(book.id)
    expect((await service.read(book.id)).text).toBe('删除回滚样本')
    expect(await readdir(path.join(userDataPath, 'books'))).toEqual([book.id])
    expect(await readFile(sourcePath, 'utf8')).toBe('删除回滚样本')
  })
})
