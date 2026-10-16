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
  return { ...actual, rename: vi.fn(actual.rename), open: vi.fn(actual.open) }
})
const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
let root: string, userData: string
const book = { id: randomUUID(), contentHash: 'a'.repeat(64) }
beforeEach(async () => {
  root = await files.mkdtemp(path.join(tmpdir(), 'congread-cache-files-'))
  userData = path.join(root, 'data'); await files.mkdir(userData)
  vi.mocked(files.rename).mockReset().mockImplementation(actual.rename)
  vi.mocked(files.open).mockReset().mockImplementation(actual.open)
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
  it('预期无缓存时拒绝覆盖后来发布的缓存', async () => {
    const store = await SearchCacheFiles.open(userData)
    const old = await store.create(book.id, book.contentHash), newer = await store.create(book.id, book.contentHash)
    build(old, '旧计算结果'); build(newer, '后来发布内容')
    await newer.publish(() => true, null)
    const published = (await store.inspectPublished(book.id))!
    await expect(old.publish(() => true, null)).rejects.toThrow()
    expect((await store.inspectPublished(book.id))!.identity.ino).toBe(published.identity.ino)
    expect(await readText(store)).toBe('后来发布内容')
    await old.cleanup(); await newer.cleanup()
  })

  it('增量复制只写受控空副本，保留发布文件字节/身份，副本更新后才能乐观发布', async () => {
    const store = await SearchCacheFiles.open(userData), first = await store.create(book.id, book.contentHash)
    build(first, '保留正文'); await first.publish(() => true); await first.cleanup()
    const previous = (await store.inspectPublished(book.id))!, before = await files.readFile(previous.filename)
    const replacement = await store.create(book.id, book.contentHash), reserved = await replacement.assertOwned()
    await replacement.seedFrom(previous)
    expect(await files.readFile(replacement.filename)).toEqual(before)
    expect((await replacement.assertOwned()).ino).toBe(reserved.ino)
    expect((await store.inspectPublished(book.id))!.identity).toMatchObject({ ino: previous.identity.ino,
      mtimeNs: previous.identity.mtimeNs, ctimeNs: previous.identity.ctimeNs, size: previous.identity.size })
    const connection = new DatabaseConnection(replacement.filename, 1000, 'DELETE').open()
    try {
      const repository = new SearchRepository(connection)
      repository.updateFields({ bookId: book.id, contentHash: book.contentHash, expectedContentHash: book.contentHash,
        expectedGeneration: repository.getGeneration(), fields: ['title'] }, chunkTxtDocument({ id: 'title', bookId: book.id,
        text: '增量标题', locator: { schemaVersion: 1, format: 'txt', offset: 0 } }, book.contentHash, { field: 'title' }))
    } finally { connection.close() }
    expect(await files.readFile(previous.filename)).toEqual(before)
    await replacement.publish(() => true, previous)
    expect((await store.inspectPublished(book.id))!.identity.ino).toBe(reserved.ino)
    expect(await readText(store)).toBe('保留正文')
    expect(await replacement.cleanup()).toBe(true)
    expect(await files.readdir(store.directory)).toEqual([`${book.id}.sqlite`])
  })

  it('复制只接受对应书籍的当前发布快照，拒绝其他路径、陈旧身份和重复覆盖副本', async () => {
    const store = await SearchCacheFiles.open(userData), first = await store.create(book.id, book.contentHash)
    build(first); await first.publish(() => true); await first.cleanup()
    const previous = (await store.inspectPublished(book.id))!
    const replacement = await store.create(book.id, book.contentHash)
    const outside = path.join(root, 'external.sqlite'); await files.copyFile(previous.filename, outside)
    const external = await files.readFile(outside)
    await expect(replacement.seedFrom({ filename: outside, identity: await files.stat(outside, { bigint: true }) })).rejects.toThrow()
    await expect(replacement.seedFrom({ ...previous, identity: { ...previous.identity, ino: previous.identity.ino + 1n } as never })).rejects.toThrow()
    expect((await replacement.assertOwned()).size).toBe(0n)
    await replacement.seedFrom(previous)
    const copied = await files.readFile(replacement.filename)
    await expect(replacement.seedFrom(previous)).rejects.toThrow()
    expect(await files.readFile(replacement.filename)).toEqual(copied)
    expect(await files.readFile(outside)).toEqual(external)
    await replacement.cleanup()
  })

  it.each(['before', 'during'] as const)('复制 %s 取消保留原缓存，私有部分副本可回收', async (phase) => {
    const store = await SearchCacheFiles.open(userData), first = await store.create(book.id, book.contentHash)
    build(first, '多块正文'.repeat(8_000)); await first.publish(() => true); await first.cleanup()
    const previous = (await store.inspectPublished(book.id))!, before = await files.readFile(previous.filename)
    const replacement = await store.create(book.id, book.contentHash), controller = new AbortController()
    if (phase === 'before') controller.abort()
    else {
      let sourceOpens = 0
      vi.mocked(files.open).mockImplementation(async (filename, flags, mode) => {
        const handle = await actual.open(filename, flags, mode)
        // First open validates the 100-byte header; second is the actual streaming copy handle.
        if (filename === previous.filename && ++sourceOpens === 2) {
          const read = handle.read.bind(handle); let reads = 0
          vi.spyOn(handle, 'read').mockImplementation(async (...args) => {
            const result = await read(...args); if (++reads === 2) controller.abort(); return result
          })
        }
        return handle
      })
    }
    await expect(replacement.seedFrom(previous, controller.signal)).rejects.toMatchObject({ code: 'CANCELLED' })
    if (phase === 'during') {
      expect((await replacement.assertOwned()).size).toBeGreaterThan(0n)
      expect((await replacement.assertOwned()).size).toBeLessThan(previous.identity.size)
    }
    expect(await files.readFile(previous.filename)).toEqual(before)
    expect(await replacement.cleanup()).toBe(true)
  })

  it('复制期间原文件被修改时拒绝副本；不将变更快照作为成功结果发布', async () => {
    const store = await SearchCacheFiles.open(userData), first = await store.create(book.id, book.contentHash)
    build(first, '多块正文'.repeat(8_000)); await first.publish(() => true); await first.cleanup()
    const previous = (await store.inspectPublished(book.id))!, replacement = await store.create(book.id, book.contentHash)
    let sourceOpens = 0, changedDuringCopy = false
    vi.mocked(files.open).mockImplementation(async (filename, flags, mode) => {
      const handle = await actual.open(filename, flags, mode)
      if (filename === previous.filename && ++sourceOpens === 2) {
        const read = handle.read.bind(handle)
        vi.spyOn(handle, 'read').mockImplementationOnce(async (...args) => {
          const result = await read(...args)
          await files.utimes(previous.filename, new Date('2020-01-01'), new Date('2020-01-01'))
          changedDuringCopy = true
          return result
        })
      }
      return handle
    })
    await expect(replacement.seedFrom(previous)).rejects.toThrow()
    expect(changedDuringCopy).toBe(true)
    expect(await readText(store)).toContain('多块正文')
    expect(await replacement.cleanup()).toBe(true)
  })

  it('乐观发布拒绝同 hash 较新索引、缺失源和伪造源路径，不进入提交门', async () => {
    const store = await SearchCacheFiles.open(userData), first = await store.create(book.id, book.contentHash)
    build(first); await first.publish(() => true); await first.cleanup()
    const previous = (await store.inspectPublished(book.id))!, stale = await store.create(book.id, book.contentHash)
    await stale.seedFrom(previous)
    build(stale, '过期结果')
    const newer = await store.create(book.id, book.contentHash)
    build(newer, '较新结果'); await newer.publish(() => true); await newer.cleanup()
    const current = (await store.inspectPublished(book.id))!, before = await files.readFile(current.filename), commit = vi.fn(() => true)
    await expect(stale.publish(commit, previous)).rejects.toThrow()
    await expect(stale.publish(commit, { ...current, filename: path.join(root, 'unknown.sqlite') })).rejects.toThrow()
    expect(commit).not.toHaveBeenCalled()
    expect(await files.readFile(current.filename)).toEqual(before)
    await files.unlink(current.filename)
    await expect(stale.publish(commit, current)).rejects.toThrow()
    expect(commit).not.toHaveBeenCalled()
    expect(await store.inspectPublished(book.id)).toBeNull()
    expect(await stale.cleanup()).toBe(true)
  })

  it.each(['short-write', 'zero-write', 'read-failure'] as const)('复制处理 %s，源缓存不被写入，失败可安全回收', async (mode) => {
    const store = await SearchCacheFiles.open(userData), first = await store.create(book.id, book.contentHash)
    build(first, '多块正文'.repeat(8_000)); await first.publish(() => true); await first.cleanup()
    const previous = (await store.inspectPublished(book.id))!, before = await files.readFile(previous.filename)
    const replacement = await store.create(book.id, book.contentHash)
    let sourceOpens = 0, injected = false
    vi.mocked(files.open).mockImplementation(async (filename, flags, permissions) => {
      const handle = await actual.open(filename, flags, permissions)
      if (mode === 'read-failure' && filename === previous.filename && ++sourceOpens === 2) {
        const read = handle.read.bind(handle); let reads = 0
        vi.spyOn(handle, 'read').mockImplementation(async (...args) => {
          if (++reads === 2) { injected = true; throw new Error('private read failure') }
          return read(...args)
        })
      } else if (mode !== 'read-failure' && filename === replacement.filename && typeof flags === 'number' && (flags & 2) === 2) {
        // Narrow the overload under test; production always writes Buffer + explicit offsets.
        const binaryHandle = handle as unknown as { write(buffer: Buffer, offset: number, length: number, position: number):
          Promise<{ bytesWritten: number; buffer: Buffer }> }
        const write = binaryHandle.write.bind(handle)
        vi.spyOn(binaryHandle, 'write').mockImplementationOnce(async (buffer, offset, length, position) => {
          injected = true
          if (mode === 'zero-write') return { bytesWritten: 0, buffer }
          return write(buffer, offset, Math.max(1, Math.floor(length / 2)), position)
        })
      }
      return handle
    })
    if (mode === 'short-write') {
      await replacement.seedFrom(previous)
      expect(await files.readFile(replacement.filename)).toEqual(before)
    } else await expect(replacement.seedFrom(previous)).rejects.toThrow()
    expect(injected).toBe(true)
    expect(await files.readFile(previous.filename)).toEqual(before)
    expect(await replacement.cleanup()).toBe(true)
  })

  it('跨 CacheFiles 实例的同书籍发布串行核验原快照，并发增量只允许一项成功', async () => {
    const store = await SearchCacheFiles.open(userData), first = await store.create(book.id, book.contentHash)
    build(first); await first.publish(() => true); await first.cleanup()
    const previous = (await store.inspectPublished(book.id))!, left = await store.create(book.id, book.contentHash)
    const anotherStore = await SearchCacheFiles.open(userData), right = await anotherStore.create(book.id, book.contentHash)
    await left.seedFrom(previous); await right.seedFrom(previous)
    build(left, '先完成结果'); build(right, '过期并发结果')
    let release!: () => void, entered!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const started = new Promise<void>((resolve) => { entered = resolve })
    vi.mocked(files.rename).mockImplementationOnce(async (...args) => { entered(); await gate; await actual.rename(...args) })
    const firstCommit = vi.fn(() => true), secondCommit = vi.fn(() => true)
    const one = left.publish(firstCommit, previous)
    await started
    const two = right.publish(secondCommit, previous)
    // Attach a rejection observer immediately; the production rejection is still asserted below.
    void two.catch(() => undefined)
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 30))
      expect(secondCommit).not.toHaveBeenCalled()
    } finally { release() }
    await one
    await expect(two).rejects.toThrow()
    expect(firstCommit).toHaveBeenCalledOnce(); expect(secondCommit).not.toHaveBeenCalled()
    expect(await readText(store)).toBe('先完成结果')
    expect(await left.cleanup()).toBe(true); expect(await right.cleanup()).toBe(true)
    // A failed optimistic publication releases the lock for the next legitimate rebuild.
    const retry = await anotherStore.create(book.id, book.contentHash); build(retry, '后续正常结果')
    await retry.publish(() => true, (await anotherStore.inspectPublished(book.id))!)
    await retry.cleanup()
    expect(await readText(store)).toBe('后续正常结果')
  })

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
