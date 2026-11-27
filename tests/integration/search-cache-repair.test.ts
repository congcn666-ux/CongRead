// @vitest-environment node
import { createHash, randomUUID } from 'node:crypto'
import * as files from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseConnection } from '../../src/main/db/connection'
import { SearchCacheFiles, type SearchCacheWorkspace } from '../../src/main/services/search/cache-files'
import { SearchRepository } from '../../src/main/services/search/repository'
import { ReadOnlySearchConnection } from '../../src/main/services/search/read-only-connection'
import { chunkTxtDocument } from '../../src/main/services/search/txt-chunks'
import { assertSearchCacheIntegrity } from '../../src/main/services/search/integrity'

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  return { ...actual, rename: vi.fn(actual.rename), open: vi.fn(actual.open) }
})
const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
let root: string, userData: string
const book = { id: randomUUID(), contentHash: createHash('sha256').update('新索引正文').digest('hex') }
beforeEach(async () => {
  root = await files.mkdtemp(path.join(tmpdir(), 'congread-cache-repair-')); userData = path.join(root, 'data')
  await files.mkdir(userData)
  vi.mocked(files.rename).mockReset().mockImplementation(actual.rename)
  vi.mocked(files.open).mockReset().mockImplementation(actual.open)
})
afterEach(async () => { vi.restoreAllMocks(); await files.rm(root, { recursive: true, force: true }) })
function build(workspace: SearchCacheWorkspace) {
  const writer = new DatabaseConnection(workspace.filename, 1000, 'DELETE').open()
  try {
    new SearchRepository(writer).replaceBook(book, chunkTxtDocument({ id: 'body', bookId: book.id, text: '新索引正文',
      locator: { schemaVersion: 1, format: 'txt', offset: 0 } }, book.contentHash))
    assertSearchCacheIntegrity(writer, book)
  } finally { writer.close() }
}
async function fixture(bytes = Buffer.from('无法识别的旧缓存')) {
  const cache = await SearchCacheFiles.open(userData), filename = path.join(cache.directory, `${book.id}.sqlite`)
  await files.writeFile(filename, bytes)
  const previous = (await cache.inspectRepairTarget(book.id))!, working = await cache.create(book.id, book.contentHash)
  build(working)
  return { cache, filename, previous, working, bytes }
}
async function retained(cache: SearchCacheFiles) {
  return (await files.readdir(cache.directory)).filter((name) => name.endsWith('.retained'))
}

describe('SEARCH-CORE-06B 保留旧字节的修复发布', () => {
  it.each([Buffer.alloc(0), Buffer.from('unknown non-SQLite'), Buffer.from('SQLite format 3\0损坏头')])('旧文件 %# 无有效头也不丢失，先保留副本再原子发布', async (bytes) => {
    const f = await fixture(bytes), reserved = await f.working.assertOwned(), commit = vi.fn(() => true)
    await expect(f.cache.inspectPublished(book.id)).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    await f.working.publishRepair(commit, f.previous)
    expect(commit).toHaveBeenCalledOnce()
    expect((await f.cache.inspectPublished(book.id))?.identity.ino).toBe(reserved.ino)
    const backups = await retained(f.cache)
    expect(backups).toHaveLength(1); expect(backups[0]).toMatch(new RegExp(`^${book.id}\\.[0-9a-f-]+\\.retained$`))
    expect(await files.readFile(path.join(f.cache.directory, backups[0]!, 'index.sqlite'))).toEqual(bytes)
    const reader = new ReadOnlySearchConnection(f.filename)
    try { expect(new SearchRepository(reader, { readOnly: true }).getStatus(book).state).toBe('ready') } finally { reader.close() }
    expect(await f.working.cleanup()).toBe(true)
    expect(await files.readdir(f.cache.directory)).toHaveLength(2)
  })
  it('事实数据库被误放在缓存路径时保留完整字节，不执行其 schema 或修改外部事实文件', async () => {
    const facts = path.join(userData, 'facts.sqlite'), writer = new DatabaseConnection(facts, 1000, 'DELETE').open()
    try { writer.database.exec("CREATE TABLE facts(value TEXT); INSERT INTO facts VALUES('不可丢失的事实')") } finally { writer.close() }
    const bytes = await files.readFile(facts), f = await fixture(bytes)
    await f.working.publishRepair(() => true, f.previous); await f.working.cleanup()
    const [backup] = await retained(f.cache)
    expect(await files.readFile(path.join(f.cache.directory, backup!, 'index.sqlite'))).toEqual(bytes)
    expect(await files.readFile(facts)).toEqual(bytes)
  })
  it('缺失目标只在仍然缺失时发布，不保留空的假备份', async () => {
    const cache = await SearchCacheFiles.open(userData), working = await cache.create(book.id, book.contentHash)
    build(working)
    expect(await cache.inspectRepairTarget(book.id)).toBeNull()
    await working.publishRepair(() => true, null); await working.cleanup()
    expect(await retained(cache)).toEqual([])
    expect((await cache.inspectPublished(book.id))?.filename).toBe(path.join(cache.directory, `${book.id}.sqlite`))
  })
  it.each(['modified', 'replaced', 'removed', 'created', 'foreign-path'] as const)('拒绝 %s 陈旧快照，不进入提交门', async (mode) => {
    const f = await fixture(), commit = vi.fn(() => true)
    let previous = f.previous
    if (mode === 'modified') await files.writeFile(f.filename, '更晚的文件')
    else if (mode === 'replaced') { await files.unlink(f.filename); await files.writeFile(f.filename, '更晚的文件') }
    else if (mode === 'removed') await files.unlink(f.filename)
    else if (mode === 'foreign-path') previous = { ...previous, filename: path.join(root, 'unknown.sqlite') }
    const before = await files.readFile(f.filename).catch(() => null)
    await expect(f.working.publishRepair(commit, mode === 'created' ? null : previous)).rejects.toThrow()
    expect(commit).not.toHaveBeenCalled()
    expect(await files.readFile(f.filename).catch(() => null)).toEqual(before)
    expect(await retained(f.cache)).toEqual([])
    expect(await f.working.cleanup()).toBe(true)
  })
  it.each(['hardlink', 'sidecar', 'directory', 'oversize', 'junction-parent'] as const)('拒绝 %s，保留目标与未知文件', async (mode) => {
    const f = await fixture(), unknown = path.join(root, 'unknown'), commit = vi.fn(() => true)
    let target = f.filename
    if (mode === 'hardlink') await files.link(f.filename, unknown)
    else if (mode === 'sidecar') await files.writeFile(f.filename + '-journal', 'unknown journal')
    else if (mode === 'directory') { await files.unlink(f.filename); await files.mkdir(f.filename) }
    else if (mode === 'oversize') await files.truncate(f.filename, 512 * 1024 * 1024 + 1)
    else { await files.rename(f.cache.directory, unknown); await files.symlink(unknown, f.cache.directory, 'junction'); target = path.join(unknown, `${book.id}.sqlite`) }
    await expect(f.working.publishRepair(commit, f.previous)).rejects.toThrow()
    expect(commit).not.toHaveBeenCalled()
    const stats = await files.lstat(target)
    if (mode === 'directory') expect(stats.isDirectory()).toBe(true)
    else if (mode === 'oversize') expect(stats.size).toBe(512 * 1024 * 1024 + 1)
    else expect(await files.readFile(target)).toEqual(f.bytes)
    if (mode === 'hardlink') expect(await files.readFile(unknown)).toEqual(f.bytes)
    if (mode === 'sidecar') expect(await files.readFile(target + '-journal', 'utf8')).toBe('unknown journal')
  })
  it.each(['before', 'copy', 'gate'] as const)('取消发生在 %s 时旧目标不变，只清理自有未封存副本', async (phase) => {
    const f = await fixture(Buffer.from('大块旧数据'.repeat(8000))), controller = new AbortController(), commit = vi.fn(() => phase !== 'gate')
    if (phase === 'before') controller.abort()
    else if (phase === 'copy') {
      vi.mocked(files.open).mockImplementation(async (filename, flags, mode) => {
        const handle = await actual.open(filename, flags, mode)
        if (filename === f.filename && typeof flags === 'number') {
          const read = handle.read.bind(handle)
          vi.spyOn(handle, 'read').mockImplementationOnce(async (...args) => { const result = await read(...args); controller.abort(); return result })
        }
        return handle
      })
    }
    await expect(f.working.publishRepair(commit, f.previous, controller.signal)).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(await files.readFile(f.filename)).toEqual(f.bytes)
    if (phase !== 'gate') { expect(commit).not.toHaveBeenCalled(); expect(await retained(f.cache)).toEqual([]) }
    else {
      expect(commit).toHaveBeenCalledOnce()
      const [backup] = await retained(f.cache)
      expect(await files.readFile(path.join(f.cache.directory, backup!, 'index.sqlite'))).toEqual(f.bytes)
    }
    expect(await f.working.cleanup()).toBe(true)
  })
  it.each(['before-retain', 'after-retain', 'before-publish', 'after-publish'] as const)('处理 %s 移动故障，不丢失旧字节或误认发布成功', async (phase) => {
    const f = await fixture(); let injected = false
    vi.mocked(files.rename).mockImplementation(async (from, to) => {
      const sealing = String(to).endsWith('.retained'), publication = from === f.working.filename
      const match = phase.includes('retain') ? sealing : publication
      if (!match || injected) return actual.rename(from, to)
      injected = true
      if (phase.startsWith('after')) await actual.rename(from, to)
      throw new Error('private path failure')
    })
    const operation = f.working.publishRepair(() => true, f.previous)
    if (phase.startsWith('after')) {
      await operation
      expect((await f.cache.inspectPublished(book.id))?.identity.ino).toBe((await files.stat(f.filename, { bigint: true })).ino)
    } else {
      await expect(operation).rejects.toThrow()
      expect(await files.readFile(f.filename)).toEqual(f.bytes)
    }
    expect(injected).toBe(true)
    if (phase !== 'before-retain') {
      const [backup] = await retained(f.cache)
      expect(await files.readFile(path.join(f.cache.directory, backup!, 'index.sqlite'))).toEqual(f.bytes)
    }
    expect(await f.working.cleanup()).toBe(true)
  })
  it('封存期间原目标被替换时拒绝，不覆盖新文件，旧数据副本保留', async () => {
    const f = await fixture(), commit = vi.fn(() => true)
    vi.mocked(files.rename).mockImplementation(async (from, to) => {
      await actual.rename(from, to)
      if (String(to).endsWith('.retained')) await files.writeFile(f.filename, '晚到的新数据')
    })
    await expect(f.working.publishRepair(commit, f.previous)).rejects.toThrow()
    expect(commit).not.toHaveBeenCalled(); expect(await files.readFile(f.filename, 'utf8')).toBe('晚到的新数据')
    const [backup] = await retained(f.cache)
    expect(await files.readFile(path.join(f.cache.directory, backup!, 'index.sqlite'))).toEqual(f.bytes)
    await f.working.cleanup()
  })
  it('两个修复者对同一快照串行核验，只有第一个提交，后者不覆盖或再次封存', async () => {
    const f = await fixture(), another = await (await SearchCacheFiles.open(userData)).create(book.id, book.contentHash)
    build(another)
    const commits = [vi.fn(() => true), vi.fn(() => true)]
    const results = await Promise.allSettled([f.working.publishRepair(commits[0]!, f.previous), another.publishRepair(commits[1]!, f.previous)])
    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'rejected'])
    expect(commits[0]).toHaveBeenCalledOnce(); expect(commits[1]).not.toHaveBeenCalled()
    expect(await retained(f.cache)).toHaveLength(1)
    expect(await f.working.cleanup()).toBe(true); expect(await another.cleanup()).toBe(true)
  })
  it('等待旧读者及等待其他发布者都可取消，取消后立刻允许读取且旧目标和封存副本逐字节完整', async () => {
    const f = await fixture(), releaseOriginal = f.cache.tryReadPublished(book.id)!
    const repair = new AbortController(), queued = new AbortController(), commit = vi.fn(() => true)
    const second = await f.cache.create(book.id, book.contentHash); build(second)
    const operation = f.working.publishRepair(commit, f.previous, repair.signal)
    const cancelledRepair = expect(operation).rejects.toMatchObject({ code: 'CANCELLED' })
    try {
      await vi.waitFor(() => {
        const release = f.cache.tryReadPublished(book.id)
        release?.(); expect(release).toBeNull()
      })
      const cancelledQueued = expect(second.publish(commit, undefined, queued.signal)).rejects.toMatchObject({ code: 'CANCELLED' })
      queued.abort(); await cancelledQueued
      expect(f.cache.tryReadPublished(book.id)).toBeNull()
      repair.abort(); await cancelledRepair
      const allowed = f.cache.tryReadPublished(book.id)
      expect(allowed).toBeTypeOf('function'); allowed?.()
      expect(commit).not.toHaveBeenCalled(); expect(await files.readFile(f.filename)).toEqual(f.bytes)
      const [backup] = await retained(f.cache)
      expect(await files.readFile(path.join(f.cache.directory, backup!, 'index.sqlite'))).toEqual(f.bytes)
    } finally { releaseOriginal(); repair.abort(); queued.abort(); await Promise.allSettled([operation]) }
    await second.publishRepair(commit, f.previous)
    expect(commit).toHaveBeenCalledOnce()
    expect(await f.working.cleanup()).toBe(true); expect(await second.cleanup()).toBe(true)
  })
  it.each(['read-failure', 'zero-write'] as const)('保留副本发生 %s 时不进入提交，旧文件仍是唯一有效来源', async (mode) => {
    const f = await fixture(Buffer.from('多块原数据'.repeat(8000))), commit = vi.fn(() => true)
    vi.mocked(files.open).mockImplementation(async (filename, flags, permissions) => {
      const handle = await actual.open(filename, flags, permissions)
      if (mode === 'read-failure' && filename === f.filename && typeof flags === 'number') {
        vi.spyOn(handle, 'read').mockRejectedValueOnce(new Error('private read failure'))
      } else if (mode === 'zero-write' && typeof flags === 'number' && (flags & 2) === 2) {
        const binary = handle as unknown as { write(buffer: Buffer, offset: number, length: number, position: number):
          Promise<{ bytesWritten: number; buffer: Buffer }> }
        vi.spyOn(binary, 'write').mockImplementationOnce(async (buffer) => ({ bytesWritten: 0, buffer }))
      }
      return handle
    })
    await expect(f.working.publishRepair(commit, f.previous)).rejects.toThrow()
    expect(commit).not.toHaveBeenCalled(); expect(await files.readFile(f.filename)).toEqual(f.bytes)
    expect(await retained(f.cache)).toEqual([])
    await f.working.cleanup()
    expect(await files.readdir(f.cache.directory)).toEqual([`${book.id}.sqlite`])
  })
  it('提交门核验抛错时不发布；随后新的修复者仍可取得锁并成功', async () => {
    const f = await fixture(), commit = vi.fn(() => { throw new Error('facts changed') })
    await expect(f.working.publishRepair(commit, f.previous)).rejects.toThrow('facts changed')
    expect(await files.readFile(f.filename)).toEqual(f.bytes)
    expect(await retained(f.cache)).toHaveLength(1)
    await f.working.publishRepair(() => true, f.previous)
    expect((await f.cache.inspectPublished(book.id))?.identity.ino).not.toBe(f.previous.identity.ino)
    expect(await retained(f.cache)).toHaveLength(2)
    await f.working.cleanup()
  })
})
