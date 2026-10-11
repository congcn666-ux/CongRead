// @vitest-environment node
import { randomUUID } from 'node:crypto'
import * as files from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseConnection } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { BookImportService } from '../../src/main/services/book-import-service'
import { digestCanonicalFile } from '../../src/main/services/import/digest'
import { recoverImports } from '../../src/main/services/import/recovery'
import { POST_IMPORT_FILE } from '../../src/main/services/import/post-processing'
import { IMPORT_INTENT_FILE, IMPORT_OWNER_FILE, ImportWorkspace } from '../../src/main/services/import/workspace'
import { LibraryRepository } from '../../src/main/services/library-repository'
import type { LibraryRepositoryContract } from '../../src/main/services/repository-contracts'
import type { Book } from '../../src/shared/models'

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, unlink: vi.fn(actual.unlink) }
})
const actualFiles = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
let root: string, userData: string, connection: DatabaseConnection | undefined
beforeEach(async () => {
  root = await files.mkdtemp(path.join(os.tmpdir(), 'congread-recovery-')); userData = path.join(root, 'data')
  vi.mocked(files.unlink).mockReset().mockImplementation(actualFiles.unlink)
})
afterEach(async () => {
  vi.restoreAllMocks(); connection?.close(); connection = undefined
  await files.rm(root, { recursive: true, force: true })
})
function repository(kind: 'json' | 'sqlite'): LibraryRepositoryContract {
  if (kind === 'json') return new LibraryRepository(userData)
  connection?.close(); connection = new DatabaseConnection(path.join(root, 'test.sqlite')).open()
  return createSqliteRepositoryContext(connection).library
}
async function stage(library: LibraryRepositoryContract, committed = true) {
  const workspace = await ImportWorkspace.create(userData, randomUUID(), library.importBackend)
  const content = path.join(workspace.temporaryDirectory, 'content.txt')
  await files.writeFile(content, '恢复正文\n第二行')
  await files.writeFile(path.join(workspace.temporaryDirectory, 'source.bin'), '恢复正文\r\n第二行')
  const digest = await digestCanonicalFile(content, new AbortController().signal)
  const book: Book = { id: workspace.id, title: '恢复样书', originalFileName: '恢复.txt', originalPath: path.join(root, 'missing.txt'),
    sourceEncoding: 'utf-8', ...digest, importedAt: '2026-10-11T00:00:00.000Z', lastReadAt: null,
    progress: { anchorOffset: 0, percentage: 0, updatedAt: null } }
  await workspace.writeIntent(book)
  if (committed) await library.add(book)
  return { workspace, book }
}
async function expectReadable(library: LibraryRepositoryContract, book: Book) {
  expect((await new BookImportService(userData, library).read(book.id)).text).toBe('恢复正文\n第二行')
  expect((await files.readdir(path.join(userData, 'books', book.id))).sort()).toEqual(['content.txt', POST_IMPORT_FILE, 'source.bin'].sort())
}

describe.each(['json', 'sqlite'] as const)('%s 重启恢复', (kind) => {
  it('没有导入目录时不创建文件或数据', async () => {
    expect(await recoverImports(userData, repository(kind))).toEqual({ recovered: 0, cleaned: 0 })
    await expect(files.lstat(userData)).rejects.toMatchObject({ code: 'ENOENT' })
  })
  it.each(['partial', 'truncated-intent', 'full'] as const)('仅清理已认领且没有数据库记录的 %s 副本', async (state) => {
    const library = repository(kind), { workspace } = await stage(library, false)
    if (state === 'partial') await files.unlink(path.join(workspace.temporaryDirectory, 'content.txt'))
    if (state === 'truncated-intent') await files.writeFile(path.join(workspace.temporaryDirectory, IMPORT_INTENT_FILE), '{')
    expect(await recoverImports(userData, repository(kind))).toEqual({ recovered: 0, cleaned: 1 })
    expect(await files.readdir(path.join(userData, 'books'))).toEqual([])
    expect(await recoverImports(userData, repository(kind))).toEqual({ recovered: 0, cleaned: 0 })
  })
  it.each([false, true])('数据库已提交的副本（已移动=%s）恢复可读，重复执行无副作用', async (published) => {
    const { workspace, book } = await stage(repository(kind))
    if (published) await files.rename(workspace.temporaryDirectory, workspace.bookDirectory)
    const library = repository(kind)
    expect(await recoverImports(userData, library)).toEqual({ recovered: 1, cleaned: 0 })
    await expectReadable(library, book)
    expect(await recoverImports(userData, repository(kind))).toEqual({ recovered: 0, cleaned: 0 })
  })
  it('只剩归属凭据时仍能收尾；已修改的阅读进度不被重置', async () => {
    const library = repository(kind), { workspace, book } = await stage(library)
    await library.updateProgress(book.id, 2)
    await files.rename(workspace.temporaryDirectory, workspace.bookDirectory)
    await files.unlink(path.join(workspace.bookDirectory, IMPORT_INTENT_FILE))
    const restarted = repository(kind)
    expect(await recoverImports(userData, restarted)).toEqual({ recovered: 1, cleaned: 0 })
    await expectReadable(restarted, book)
    expect((await restarted.get(book.id)).progress.anchorOffset).toBe(2)
  })
  it.each(['hash', 'missing', 'intent', 'row-mismatch'] as const)('%s 损坏时保留副本与记录，拒绝开放半完成书架', async (fault) => {
    const library = repository(kind), { workspace, book } = await stage(library)
    if (fault === 'hash') await files.writeFile(path.join(workspace.temporaryDirectory, 'content.txt'), '被篡改的正文')
    if (fault === 'missing') await files.unlink(path.join(workspace.temporaryDirectory, 'content.txt'))
    if (fault === 'intent') await files.writeFile(path.join(workspace.temporaryDirectory, IMPORT_INTENT_FILE), '{')
    if (fault === 'row-mismatch') await files.writeFile(path.join(workspace.temporaryDirectory, IMPORT_INTENT_FILE),
      JSON.stringify({ schemaVersion: 1, book: { ...book, contentHash: 'b'.repeat(64) } }))
    await expect(recoverImports(userData, library)).rejects.toBeDefined()
    expect((await library.get(book.id)).id).toBe(book.id)
    expect((await files.lstat(workspace.temporaryDirectory)).isDirectory()).toBe(true)
    await expect(files.lstat(workspace.bookDirectory)).rejects.toMatchObject({ code: 'ENOENT' })
  })
  it('移动失败保留完整事实数据，下一次恢复成功', async () => {
    const { workspace, book } = await stage(repository(kind))
    const failure = vi.spyOn(ImportWorkspace.prototype, 'publish').mockRejectedValueOnce(new Error('disk failure'))
    await expect(recoverImports(userData, repository(kind))).rejects.toThrow('disk failure')
    expect((await files.lstat(workspace.temporaryDirectory)).isDirectory()).toBe(true)
    failure.mockRestore()
    const library = repository(kind)
    expect(await recoverImports(userData, library)).toEqual({ recovered: 1, cleaned: 0 })
    await expectReadable(library, book)
  })
  it('未认领目录保留；若它被本后端记录引用则阻止启动', async () => {
    const library = repository(kind), { workspace, book } = await stage(library, false)
    await files.unlink(path.join(workspace.temporaryDirectory, IMPORT_OWNER_FILE))
    expect(await recoverImports(userData, library)).toEqual({ recovered: 0, cleaned: 0 })
    expect(await files.readFile(path.join(workspace.temporaryDirectory, 'content.txt'), 'utf8')).toBe('恢复正文\n第二行')
    await library.add(book)
    await expect(recoverImports(userData, library)).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
  })
  it('另一存储后端遗留的目录不认领、不删除', async () => {
    const library = repository(kind), backend = kind === 'json' ? 'sqlite' : 'legacy-json'
    const workspace = await ImportWorkspace.create(userData, randomUUID(), backend)
    await files.writeFile(path.join(workspace.temporaryDirectory, 'keep.txt'), '属于另一后端')
    expect(await recoverImports(userData, library)).toEqual({ recovered: 0, cleaned: 0 })
    expect(await files.readFile(path.join(workspace.temporaryDirectory, 'keep.txt'), 'utf8')).toBe('属于另一后端')
  })
  it('真实导入补偿失败后可以用重新打开的 Repository 恢复', async () => {
    const source = path.join(root, 'source.txt'); await files.writeFile(source, '恢复正文\n第二行')
    const library = repository(kind)
    vi.spyOn(ImportWorkspace.prototype, 'publish').mockRejectedValueOnce(new Error('move failure'))
    vi.spyOn(library, 'discardImport').mockRejectedValueOnce(new Error('rollback failure'))
    await expect(new BookImportService(userData, library).import(source)).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    const [book] = await library.list()
    vi.restoreAllMocks()
    const restarted = repository(kind)
    expect(await recoverImports(userData, restarted)).toEqual({ recovered: 1, cleaned: 0 })
    await expectReadable(restarted, book)
  })
})

it('SQLite 软删除记录仍保有资产归属，恢复不会误清理或撤销软删除', async () => {
  const library = repository('sqlite'), { book } = await stage(library)
  connection!.database.prepare('UPDATE books SET deleted_at = ? WHERE id = ?').run('2026-10-11T00:00:00.000Z', book.id)
  const restarted = repository('sqlite')
  expect(await recoverImports(userData, restarted)).toEqual({ recovered: 1, cleaned: 0 })
  expect(await restarted.list()).toEqual([])
  expect(await files.readFile(path.join(userData, 'books', book.id, 'content.txt'), 'utf8')).toBe('恢复正文\n第二行')
  expect(connection!.database.prepare('SELECT deleted_at FROM books WHERE id = ?').get(book.id))
    .toEqual({ deleted_at: '2026-10-11T00:00:00.000Z' })
})

it.each(['oversized', 'truncated', 'inode', 'hardlink'] as const)('归属凭据 %s 时不清理未知数据', async (fault) => {
  const library = repository('json'), { workspace } = await stage(library, false), owner = path.join(workspace.temporaryDirectory, IMPORT_OWNER_FILE)
  if (fault === 'oversized') await files.writeFile(owner, ' '.repeat(1025))
  if (fault === 'truncated') await files.writeFile(owner, '{')
  if (fault === 'inode') {
    const value = JSON.parse(await files.readFile(owner, 'utf8')) as Record<string, unknown>
    await files.writeFile(owner, JSON.stringify({ ...value, ino: '0' }))
  }
  if (fault === 'hardlink') await files.link(owner, path.join(root, 'linked-owner.json'))
  await expect(recoverImports(userData, library)).rejects.toMatchObject({ code: 'INVALID_CONTENT' })
  expect(await files.readFile(path.join(workspace.temporaryDirectory, 'content.txt'), 'utf8')).toBe('恢复正文\n第二行')
})

it('UUID 目录 junction 不被跟随或清理', async () => {
  const library = repository('json'), outside = path.join(root, 'outside')
  await files.mkdir(outside); await files.writeFile(path.join(outside, 'keep.txt'), '保留外部数据')
  await files.mkdir(path.join(userData, 'books'), { recursive: true })
  await files.symlink(outside, path.join(userData, 'books', `${randomUUID()}.tmp`), 'junction')
  await expect(recoverImports(userData, library)).rejects.toMatchObject({ code: 'PATH_NOT_ALLOWED' })
  expect(await files.readFile(path.join(outside, 'keep.txt'), 'utf8')).toBe('保留外部数据')
})

it('凭据删除失败不反转成功导入，下一次启动收尾且保持可读', async () => {
  const library = repository('json'), source = path.join(root, 'source.txt'); await files.writeFile(source, '恢复正文\n第二行')
  vi.mocked(files.unlink).mockImplementationOnce(async (filename) => {
    await actualFiles.unlink(filename)
    vi.mocked(files.unlink).mockRejectedValueOnce(new Error('owner unlink failed'))
  })
  const book = await new BookImportService(userData, library).import(source)
  expect((await files.readdir(path.join(userData, 'books', book.id))).sort()).toEqual(['content.txt', IMPORT_OWNER_FILE, POST_IMPORT_FILE, 'source.bin'].sort())
  expect(await recoverImports(userData, repository('json'))).toEqual({ recovered: 1, cleaned: 0 })
  await expectReadable(library, book)
})

it('合法长 Unicode 来源信息使用有界意图读取，不能被 64KiB 错误截断', async () => {
  const library = repository('json'), { workspace, book } = await stage(library, false)
  const longBook = { ...book, originalPath: path.parse(root).root + '长'.repeat(30000) }
  await files.writeFile(path.join(workspace.temporaryDirectory, IMPORT_INTENT_FILE), JSON.stringify({ schemaVersion: 1, book: longBook }))
  await library.add(longBook)
  expect(await recoverImports(userData, library)).toEqual({ recovered: 1, cleaned: 0 })
  await expectReadable(library, longBook)
})

it('认领后归属凭据变化时拒绝清理，保留待确认副本', async () => {
  const library = repository('json'), { workspace } = await stage(library, false), get = library.getForImportRecovery.bind(library)
  vi.spyOn(library, 'getForImportRecovery').mockImplementationOnce(async (id) => {
    const owner = path.join(workspace.temporaryDirectory, IMPORT_OWNER_FILE)
    await files.writeFile(owner, await files.readFile(owner))
    await files.utimes(owner, new Date(), new Date('2020-01-01T00:00:00Z'))
    return get(id)
  })
  await expect(recoverImports(userData, library)).rejects.toMatchObject({ code: 'INVALID_CONTENT' })
  expect(await files.readFile(path.join(workspace.temporaryDirectory, 'content.txt'), 'utf8')).toBe('恢复正文\n第二行')
})
