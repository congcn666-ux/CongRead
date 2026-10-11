// @vitest-environment node
import * as files from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseConnection } from '../../src/main/db/connection'
import { SearchCacheFiles, type SearchCacheWorkspace } from '../../src/main/services/search/cache-files'
import { SearchRepository } from '../../src/main/services/search/repository'
import { chunkTxtDocument } from '../../src/main/services/search/txt-chunks'

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  return { ...actual, rename: vi.fn(actual.rename) }
})
const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
let root: string, userData: string
const book = { id: randomUUID(), contentHash: 'a'.repeat(64) }
beforeEach(async () => {
  root = await files.mkdtemp(path.join(tmpdir(), 'congread-cache-files-'))
  userData = path.join(root, 'data'); await files.mkdir(userData)
  vi.mocked(files.rename).mockReset().mockImplementation(actual.rename)
})
afterEach(async () => { vi.restoreAllMocks(); await files.rm(root, { recursive: true, force: true }) })
function build(workspace: SearchCacheWorkspace, text = '阅读星河', target = book) {
  const connection = new DatabaseConnection(workspace.filename, 1000, 'DELETE').open()
  try {
    new SearchRepository(connection).replaceBook(target, chunkTxtDocument({ id: 'body', bookId: target.id,
      text, locator: { schemaVersion: 1, format: 'txt', offset: 0 } }, target.contentHash))
  } finally { connection.close() }
}
async function readText(store: SearchCacheFiles): Promise<string> {
  const published = await store.inspectPublished(book.id)
  const connection = new DatabaseConnection(published!.filename, 1000, 'DELETE').open()
  try { return String(connection.database.prepare('SELECT body FROM search_chunks').get()?.body) }
  finally { connection.close() }
}

describe('SEARCH-CORE-03B2 安全缓存发布', () => {
  it('受控目录内创建、验证并同盘发布，重建原子替换旧索引', async () => {
    const store = await SearchCacheFiles.open(userData)
    expect(await store.inspectPublished(book.id)).toBeNull()
    const first = await store.create(book.id, book.contentHash)
    build(first)
    const commit = vi.fn(() => true)
    await first.publish(commit)
    expect(typeof (await store.inspectPublished(book.id))?.identity.ino).toBe('bigint')
    expect(commit).toHaveBeenCalledOnce()
    expect(await readText(store)).toBe('阅读星河')
    expect(await first.cleanup()).toBe(true)
    const second = await store.create(book.id, book.contentHash)
    build(second, '新的正文')
    await second.publish(() => true)
    expect(await second.cleanup()).toBe(true)
    expect(await readText(store)).toBe('新的正文')
    expect(await files.readdir(store.directory)).toEqual([`${book.id}.sqlite`])
  })

  it('提交门拒绝时不发布，旧索引不变，私有暂存可安全清理', async () => {
    const store = await SearchCacheFiles.open(userData), first = await store.create(book.id, book.contentHash)
    build(first); await first.publish(() => true); await first.cleanup()
    const replacement = await store.create(book.id, book.contentHash)
    build(replacement, '不应发布')
    await expect(replacement.publish(() => false)).rejects.toThrow('取消')
    expect(await readText(store)).toBe('阅读星河')
    expect(await replacement.cleanup()).toBe(true)
  })

  it.each(['before', 'after'] as const)('rename %s-effect 故障不产生半份索引', async (effect) => {
    const store = await SearchCacheFiles.open(userData), first = await store.create(book.id, book.contentHash)
    build(first); await first.publish(() => true); await first.cleanup()
    const replacement = await store.create(book.id, book.contentHash)
    build(replacement, '新的正文')
    vi.mocked(files.rename).mockImplementationOnce(async (...args) => {
      if (effect === 'after') await actual.rename(...args)
      throw new Error('rename failure')
    })
    if (effect === 'before') await expect(replacement.publish(() => true)).rejects.toThrow()
    else await replacement.publish(() => true)
    expect(await readText(store)).toBe(effect === 'before' ? '阅读星河' : '新的正文')
    expect(await replacement.cleanup()).toBe(true)
  })

  it('不覆盖未知文件、事实库头、错误书籍或错误 hash 的暂存', async () => {
    const store = await SearchCacheFiles.open(userData)
    for (const target of [{ ...book, id: randomUUID() }, { ...book, contentHash: 'b'.repeat(64) }]) {
      const workspace = await store.create(book.id, book.contentHash)
      build(workspace, '正文', target)
      await expect(workspace.publish(() => true)).rejects.toThrow()
      expect(await workspace.cleanup()).toBe(true)
    }
    const workspace = await store.create(book.id, book.contentHash)
    build(workspace)
    const target = path.join(store.directory, `${book.id}.sqlite`)
    await files.writeFile(target, 'unknown preserve')
    await expect(workspace.publish(() => true)).rejects.toThrow()
    expect(await files.readFile(target, 'utf8')).toBe('unknown preserve')
    expect(await workspace.cleanup()).toBe(true)
    await files.unlink(target)
    const facts = new DatabaseConnection(target, 1000, 'DELETE').open()
    try { facts.database.exec('CREATE TABLE facts(value TEXT); INSERT INTO facts VALUES (\'preserve\')') } finally { facts.close() }
    const before = await files.readFile(target)
    const protectedWorkspace = await store.create(book.id, book.contentHash); build(protectedWorkspace)
    await expect(protectedWorkspace.publish(() => true)).rejects.toThrow()
    expect(await files.readFile(target)).toEqual(before)
    expect(await protectedWorkspace.cleanup()).toBe(true)
  })

  it('拒绝目录 junction、硬链接、缓存 sidecar 和未知清理文件', async () => {
    const outside = path.join(root, 'outside'); await files.mkdir(outside)
    await files.symlink(outside, path.join(userData, 'search-cache'), process.platform === 'win32' ? 'junction' : 'dir')
    await expect(SearchCacheFiles.open(userData)).rejects.toThrow()
    await files.unlink(path.join(userData, 'search-cache'))
    const store = await SearchCacheFiles.open(userData), workspace = await store.create(book.id, book.contentHash)
    build(workspace)
    const external = path.join(outside, 'preserve.sqlite')
    await files.link(workspace.filename, external)
    await expect(workspace.publish(() => true)).rejects.toThrow()
    expect(await workspace.cleanup()).toBe(false)
    await files.unlink(external)
    await files.writeFile(path.join(workspace.directory, 'unknown'), 'preserve')
    expect(await workspace.cleanup()).toBe(false)
    expect(await files.readFile(path.join(workspace.directory, 'unknown'), 'utf8')).toBe('preserve')
    await files.writeFile(path.join(store.directory, `${book.id}.sqlite-wal`), 'preserve')
    await expect(store.inspectPublished(book.id)).rejects.toThrow()
  })

  it('根目录或临时目录替换后拒绝发布和清理，不遍历替换目录', async () => {
    const store = await SearchCacheFiles.open(userData), workspace = await store.create(book.id, book.contentHash)
    build(workspace)
    const retained = `${workspace.directory}.retained`
    await actual.rename(workspace.directory, retained)
    await files.mkdir(workspace.directory)
    await files.writeFile(path.join(workspace.directory, 'index.sqlite'), 'preserve')
    await expect(workspace.publish(() => true)).rejects.toThrow()
    expect(await workspace.cleanup()).toBe(false)
    expect(await files.readFile(path.join(workspace.directory, 'index.sqlite'), 'utf8')).toBe('preserve')
    const movedRoot = `${store.directory}.retained`
    await actual.rename(store.directory, movedRoot)
    await files.mkdir(store.directory)
    await expect(store.inspectPublished(book.id)).rejects.toThrow()
  })

  it('非法路径标识和 hash 在创建任何缓存文件前拒绝', async () => {
    const store = await SearchCacheFiles.open(userData)
    for (const id of ['../escape', 'a:b', 'book-1', '', 'C:\\x']) await expect(store.create(id, book.contentHash)).rejects.toThrow()
    await expect(store.create(book.id, 'bad')).rejects.toThrow()
    expect(await files.readdir(store.directory)).toEqual([])
  })
})
