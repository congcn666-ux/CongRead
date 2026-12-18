// @vitest-environment node
import * as files from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseConnection } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { TxtFormatAdapter } from '../../src/main/formats'
import { BookImportService } from '../../src/main/services/book-import-service'
import { parsePostImportWork, POST_IMPORT_FILE, readPostImportWork } from '../../src/main/services/import/post-processing'
import { recoverImports } from '../../src/main/services/import/recovery'
import { ImportWorkspace } from '../../src/main/services/import/workspace'
import { LibraryRepository } from '../../src/main/services/library-repository'
import type { LibraryRepositoryContract } from '../../src/main/services/repository-contracts'

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, open: vi.fn(actual.open) }
})
const actualFiles = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
let root: string, userData: string, source: string, connection: DatabaseConnection | undefined
beforeEach(async () => {
  root = await files.mkdtemp(path.join(os.tmpdir(), 'congread-post-import-')); userData = path.join(root, 'data'); source = path.join(root, 'source.txt')
  await files.writeFile(source, '无需等待索引的正文')
  vi.mocked(files.open).mockReset().mockImplementation(actualFiles.open)
})
afterEach(async () => { vi.restoreAllMocks(); connection?.close(); connection = undefined; await files.rm(root, { recursive: true, force: true }) })
function repository(kind: 'json' | 'sqlite'): LibraryRepositoryContract {
  if (kind === 'json') return new LibraryRepository(userData)
  connection?.close(); connection = new DatabaseConnection(path.join(root, 'test.sqlite')).open()
  return createSqliteRepositoryContext(connection).library
}

describe.each(['json', 'sqlite'] as const)('%s 持久化后处理待办', (kind) => {
  it('数据库写入前保存待办，随正文一次发布；原书移动及 Repository 重开后仍能读与查询待办', async () => {
    const library = repository(kind), add = library.add.bind(library)
    vi.spyOn(library, 'add').mockImplementationOnce(async (book) => {
      const filename = path.join(userData, 'books', `${book.id}.tmp`, POST_IMPORT_FILE)
      expect(JSON.parse(await files.readFile(filename, 'utf8'))).toEqual({ schemaVersion: 1,
        bookId: book.id, contentHash: book.contentHash, pending: ['analyze', 'index'] })
      await expect(files.lstat(path.join(userData, 'books', book.id))).rejects.toMatchObject({ code: 'ENOENT' })
      return add(book)
    })
    const book = await new BookImportService(userData, library).import(source)
    await files.rename(source, `${source}.moved`)
    const restarted = repository(kind)
    expect((await new BookImportService(userData, restarted).read(book.id)).text).toBe('无需等待索引的正文')
    const work = await readPostImportWork(userData, await restarted.get(book.id))
    expect(work?.pending).toEqual(['analyze', 'index'])
    expect(Object.keys(work!).sort()).toEqual(['bookId', 'contentHash', 'pending', 'schemaVersion'])
    expect(Object.isFrozen(work)).toBe(true); expect(Object.isFrozen(work?.pending)).toBe(true)
    expect(await recoverImports(userData, restarted)).toEqual({ recovered: 0, cleaned: 0 })
  })
  it('不运行章节或索引处理器，导入返回时只有真实待办而不是假成功', async () => {
    const analyze = vi.spyOn(TxtFormatAdapter.prototype, 'getNavigation'), index = vi.spyOn(TxtFormatAdapter.prototype, 'getSearchDocuments')
    const book = await new BookImportService(userData, repository(kind)).import(source)
    expect(analyze).not.toHaveBeenCalled(); expect(index).not.toHaveBeenCalled()
    expect((await readPostImportWork(userData, book))?.pending).toEqual(['analyze', 'index'])
  })
  it('重复导入不创建第二份待办，SQLite 软删除保留待办，旧 JSON 删除清理待办', async () => {
    const service = new BookImportService(userData, repository(kind)), book = await service.import(source)
    await expect(service.import(source)).rejects.toMatchObject({ code: 'DUPLICATE_BOOK' })
    expect(await files.readdir(path.join(userData, 'books'))).toEqual([book.id])
    await service.delete(book.id)
    expect(await files.readdir(path.join(userData, 'books'))).toEqual(kind === 'sqlite' ? [book.id] : [])
  })
  it('取消与发布失败均不会留下与书籍分离的待办', async () => {
    const library = repository(kind), service = new BookImportService(userData, library)
    await expect(service.import(source, { enterCommit: () => false })).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(await files.readdir(path.join(userData, 'books'))).toEqual([])
    vi.spyOn(ImportWorkspace.prototype, 'publish').mockRejectedValueOnce(new Error('publish failure'))
    await expect(service.import(source)).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    expect(await files.readdir(path.join(userData, 'books'))).toEqual([])
    expect(await library.list()).toEqual([])
  })
  it('待办持久化故障不提交记录或半份目录，原始书籍不变', async () => {
    const library = repository(kind)
    vi.mocked(files.open).mockImplementation(async (filename, flags, mode) => {
      if (path.basename(String(filename)) === POST_IMPORT_FILE) throw Object.assign(new Error('private write failure'), { code: 'ENOSPC' })
      return actualFiles.open(filename, flags, mode)
    })
    await expect(new BookImportService(userData, library).import(source)).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    expect(await library.list()).toEqual([])
    expect(await files.readdir(path.join(userData, 'books'))).toEqual([])
    expect(await files.readFile(source, 'utf8')).toBe('无需等待索引的正文')
  })
  it('待办查询错误不阻止已发布正文阅读，也不把另一个正文版本的待办冒领', async () => {
    const library = repository(kind), service = new BookImportService(userData, library), book = await service.import(source)
    await expect(readPostImportWork(userData, { ...book, contentHash: 'b'.repeat(64) })).rejects.toMatchObject({ code: 'INVALID_CONTENT' })
    await files.writeFile(path.join(userData, 'books', book.id, POST_IMPORT_FILE), '{损坏待办')
    await expect(readPostImportWork(userData, book)).rejects.toMatchObject({ code: 'INVALID_CONTENT' })
    expect((await service.read(book.id)).text).toBe('无需等待索引的正文')
    expect(await recoverImports(userData, library)).toEqual({ recovered: 0, cleaned: 0 })
  })
  it('历史书籍无待办清单时保持兼容，可读且查询返回空', async () => {
    const service = new BookImportService(userData, repository(kind)), book = await service.import(source)
    await files.unlink(path.join(userData, 'books', book.id, POST_IMPORT_FILE))
    expect(await readPostImportWork(userData, book)).toBeNull()
    expect((await service.read(book.id)).text).toBe('无需等待索引的正文')
  })
})

it('待办在数据库提交期间被等长重写仍拒绝发布并补偿', async () => {
  const library = repository('json'), add = library.add.bind(library)
  vi.spyOn(library, 'add').mockImplementationOnce(async (book) => {
    const result = await add(book), filename = path.join(userData, 'books', `${book.id}.tmp`, POST_IMPORT_FILE)
    await files.writeFile(filename, await files.readFile(filename))
    await files.utimes(filename, new Date(), new Date('2020-01-01T00:00:00Z'))
    return result
  })
  await expect(new BookImportService(userData, library).import(source)).rejects.toMatchObject({ code: 'DECODE_FAILED' })
  expect(await library.list()).toEqual([])
  expect(await files.readdir(path.join(userData, 'books'))).toEqual([])
})

const identity = { id: '11111111-1111-4111-8111-111111111111', contentHash: 'a'.repeat(64) }
it.each([[], ['analyze'], ['index'], ['analyze', 'index']] as const)('只保留尚未确认的真实工作：%j', (...pending) => {
  // Vitest expands array cases into positional arguments.
  const value = { schemaVersion: 1, bookId: identity.id, contentHash: identity.contentHash, pending }
  expect(parsePostImportWork(value, identity).pending).toEqual(pending)
})
it.each([
  { schemaVersion: 2 }, { bookId: '../escape' }, { contentHash: 'b'.repeat(64) },
  { pending: ['index', 'index'] }, { pending: ['thumbnail'] }, { pending: 'index' }, { extra: true },
])('拒绝不匹配或无效待办：%j', (change) => {
  expect(() => parsePostImportWork({ schemaVersion: 1, bookId: identity.id, contentHash: identity.contentHash,
    pending: ['analyze', 'index'], ...change }, identity)).toThrow()
})
it('待办查询拒绝路径型 ID，不触及调用者任意目录', async () => {
  await expect(readPostImportWork(userData, { ...identity, id: '../outside' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
})
