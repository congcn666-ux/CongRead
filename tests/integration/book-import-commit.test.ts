// @vitest-environment node
import * as files from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseConnection } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { BookImportService } from '../../src/main/services/book-import-service'
import { LibraryRepository } from '../../src/main/services/library-repository'
import { IMPORT_INTENT_FILE, IMPORT_OWNER_FILE } from '../../src/main/services/import/workspace'
import { POST_IMPORT_FILE } from '../../src/main/services/import/post-processing'
import type { LibraryRepositoryContract } from '../../src/main/services/repository-contracts'
import type { Book } from '../../src/shared/models'

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, rename: vi.fn(actual.rename) }
})
const actualFiles = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
let root: string, userData: string, filePath: string, connection: DatabaseConnection | undefined
beforeEach(async () => {
  root = await files.mkdtemp(path.join(os.tmpdir(), 'congread-import-commit-'))
  userData = path.join(root, 'data'); filePath = path.join(root, 'source.txt')
  await files.writeFile(filePath, '事务正文')
  vi.mocked(files.rename).mockReset().mockImplementation(actualFiles.rename)
})
afterEach(async () => {
  vi.restoreAllMocks(); connection?.close(); connection = undefined
  await files.rm(root, { recursive: true, force: true })
})
function setup(kind: 'json' | 'sqlite'): { library: LibraryRepositoryContract; service: BookImportService } {
  let library: LibraryRepositoryContract
  if (kind === 'json') library = new LibraryRepository(userData)
  else {
    connection = new DatabaseConnection(path.join(root, 'test.sqlite')).open()
    library = createSqliteRepositoryContext(connection).library
  }
  return { library, service: new BookImportService(userData, library) }
}
function isPublication(from: Parameters<typeof files.rename>[0]): boolean {
  return /^[0-9a-f-]{36}\.tmp$/.test(path.basename(String(from)))
}
function failRename(afterEffect = false): void {
  vi.mocked(files.rename).mockImplementation(async (from, to) => {
    if (!isPublication(from)) return actualFiles.rename(from, to)
    if (afterEffect) await actualFiles.rename(from, to)
    throw Object.assign(new Error('private disk path secret'), { code: 'ENOSPC' })
  })
}

describe.each(['json', 'sqlite'] as const)('%s 单项提交与补偿', (kind) => {
  it('记录及初始进度已提交后才移动目录，正式目录从不存在一次性变为完整副本', async () => {
    const { library, service } = setup(kind)
    let checked = false
    vi.mocked(files.rename).mockImplementation(async (from, to) => {
      if (isPublication(from)) {
        const [stored] = await library.list()
        expect(stored).toMatchObject({ title: 'source', contentLength: 4, progress: { anchorOffset: 0, percentage: 0 } })
        const intent = JSON.parse(await files.readFile(path.join(String(from), IMPORT_INTENT_FILE), 'utf8')) as { book: Book }
        expect(intent.book.id).toBe(stored.id)
        await expect(files.lstat(to)).rejects.toMatchObject({ code: 'ENOENT' })
        expect((await files.readdir(from)).sort()).toEqual(['content.txt', IMPORT_INTENT_FILE, IMPORT_OWNER_FILE, POST_IMPORT_FILE, 'source.bin'].sort())
        checked = true
      }
      await actualFiles.rename(from, to)
    })
    const book = await service.import(filePath)
    expect(checked).toBe(true)
    expect((await service.read(book.id)).text).toBe('事务正文')
    expect((await files.readdir(path.join(userData, 'books', book.id))).sort()).toEqual(['content.txt', POST_IMPORT_FILE, 'source.bin'].sort())
  })

  it('数据库写入故障不发布目录，且不留下记录、进度或临时资产', async () => {
    const { library, service } = setup(kind)
    if (kind === 'sqlite') {
      connection!.database.exec(`CREATE TRIGGER reject_progress BEFORE INSERT ON reading_progress
        BEGIN SELECT RAISE(ABORT, 'injected failure'); END`)
    } else vi.spyOn(library, 'add').mockRejectedValueOnce(new Error('injected write failure'))
    await expect(service.import(filePath)).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    expect(await library.list()).toEqual([])
    expect(vi.mocked(files.rename).mock.calls.some(([from]) => isPublication(from))).toBe(false)
    expect(await files.readdir(path.join(userData, 'books'))).toEqual([])
    if (connection) expect(connection.database.prepare('SELECT count(*) AS count FROM reading_progress').get()).toEqual({ count: 0 })
  })

  it.each([false, true])('移动故障（已实际移动=%s）撤销本次记录并只清理本次目录', async (afterEffect) => {
    const { library, service } = setup(kind)
    failRename(afterEffect)
    await expect(service.import(filePath)).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    expect(await library.list()).toEqual([])
    expect(await files.readdir(path.join(userData, 'books'))).toEqual([])
    expect(await files.readFile(filePath, 'utf8')).toBe('事务正文')
    if (connection) expect(connection.database.prepare('SELECT count(*) AS count FROM reading_progress').get()).toEqual({ count: 0 })
  })

  it('Repository 提交后抛出异常仍能认领并撤销自己的记录', async () => {
    const { library, service } = setup(kind), add = library.add.bind(library)
    vi.spyOn(library, 'add').mockImplementationOnce(async (book) => { await add(book); throw new Error('after commit') })
    await expect(service.import(filePath)).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    expect(await library.list()).toEqual([])
    expect(await files.readdir(path.join(userData, 'books'))).toEqual([])
  })

  it('数据库提交期间资产被等长重写仍阻止移动并补偿记录', async () => {
    const { library, service } = setup(kind), add = library.add.bind(library)
    vi.spyOn(library, 'add').mockImplementationOnce(async (book) => {
      const stored = await add(book), content = path.join(userData, 'books', `${book.id}.tmp`, 'content.txt')
      await files.writeFile(content, '篡改正文')
      await files.utimes(content, new Date(), new Date('2020-01-01T00:00:00Z'))
      return stored
    })
    await expect(service.import(filePath)).rejects.toMatchObject({ code: 'DECODE_FAILED' })
    expect(await library.list()).toEqual([])
    expect(await files.readdir(path.join(userData, 'books'))).toEqual([])
  })

  it('补偿写入故障保留有意图记录的完整副本，不能删除仍被数据库引用的数据', async () => {
    const { library, service } = setup(kind)
    failRename(); vi.spyOn(library, 'discardImport').mockRejectedValueOnce(new Error('compensation failure'))
    await expect(service.import(filePath)).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    const [book] = await library.list(), pending = path.join(userData, 'books', `${book.id}.tmp`)
    expect(await files.readFile(path.join(pending, 'content.txt'), 'utf8')).toBe('事务正文')
    expect(JSON.parse(await files.readFile(path.join(pending, IMPORT_INTENT_FILE), 'utf8'))).toMatchObject({ book: { id: book.id } })
  })

  it('数据库记录在提交后被修改时拒绝补偿删除，保留记录与副本供恢复处理', async () => {
    const { library, service } = setup(kind), add = library.add.bind(library)
    vi.spyOn(library, 'add').mockImplementationOnce(async (book) => {
      const stored = await add(book); await library.updateProgress(book.id, 1); return stored
    })
    failRename()
    await expect(service.import(filePath)).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    const [book] = await library.list()
    expect(book.progress.anchorOffset).toBe(1)
    expect(await files.readFile(path.join(userData, 'books', `${book.id}.tmp`, 'content.txt'), 'utf8')).toBe('事务正文')
  })

  it('原子补偿可重入，只接受完整匹配的记录，不删除同 ID 不同内容', async () => {
    const { library, service } = setup(kind), book = await service.import(filePath)
    expect(await library.discardImport({ ...book, contentHash: 'b'.repeat(64) })).toBe(false)
    expect((await library.get(book.id)).contentHash).toBe(book.contentHash)
    expect(await library.discardImport(book)).toBe(true)
    expect(await library.discardImport(book)).toBe(true)
    expect(await library.list()).toEqual([])
  })
})

it('SQLite 补偿也保护兼容 Book 未暴露的元数据修改和软删除状态', async () => {
  const { library, service } = setup('sqlite'), book = await service.import(filePath), database = connection!.database
  database.prepare('UPDATE books SET author = ? WHERE id = ?').run('用户作者', book.id)
  expect(await library.discardImport(book)).toBe(false)
  database.prepare('UPDATE books SET author = NULL, status = ? WHERE id = ?').run('reading', book.id)
  expect(await library.discardImport(book)).toBe(false)
  database.prepare('UPDATE books SET status = ?, deleted_at = ? WHERE id = ?').run('unread', '2026-10-09T00:00:00.000Z', book.id)
  expect(await library.discardImport(book)).toBe(false)
  expect(database.prepare('SELECT count(*) AS count FROM books').get()).toEqual({ count: 1 })
})
