// @vitest-environment node
import * as files from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { build } from 'vite'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { DatabaseConnection } from '../../src/main/db/connection'
import { migrateDatabase } from '../../src/main/db/migrations'
import { DATABASE_MIGRATIONS } from '../../src/main/db/schema'
import { SearchCacheFiles, type CacheFile } from '../../src/main/services/search/cache-files'
import { SearchRepository } from '../../src/main/services/search/repository'
import { ReadOnlySearchConnection } from '../../src/main/services/search/read-only-connection'
import { runSearchQueryWorker, runSearchStatusWorker } from '../../src/main/services/search/query-worker-client'
import { isQueryWorkerMessage } from '../../src/main/services/search/query-worker-protocol'
import { createSpikeSample } from '../../src/main/services/search/fts-spike'
import { chunkTxtDocument } from '../../src/main/services/search/txt-chunks'
import type { SearchBookFacts } from '../../src/main/services/search/query-book'

const workerFile = path.resolve('.vite/test-query-worker/worker.cjs')
beforeAll(async () => {
  await build({ configFile: false, logLevel: 'silent', build: { ssr: path.resolve('src/main/services/search/query-worker-entry.ts'),
    outDir: path.dirname(workerFile), emptyOutDir: true, rollupOptions: { output: { format: 'cjs', entryFileNames: 'worker.cjs' } } } })
}, 30_000)
let root: string, userData: string
beforeEach(async () => {
  root = await files.mkdtemp(path.join(tmpdir(), 'congread-query-worker-')); userData = path.join(root, 'data')
  await files.mkdir(userData)
})
afterEach(async () => { await files.rm(root, { recursive: true, force: true }) })
const book: SearchBookFacts = { id: '11111111-1111-4111-8111-111111111111', contentHash: 'a'.repeat(64), format: 'txt',
  status: 'unread', deletedAt: null, tagIds: [] }
const query = { schemaVersion: 1, scope: { kind: 'book', bookId: book.id }, keyword: '阅读星', pageSize: 1 }
async function publish(text = '阅读星河\n阅读星河') {
  const cache = await SearchCacheFiles.open(userData), workspace = await cache.create(book.id, book.contentHash)
  const connection = new DatabaseConnection(workspace.filename, 1000, 'DELETE').open()
  try {
    new SearchRepository(connection).replaceBook(book, chunkTxtDocument({ id: 'body', bookId: book.id, text,
      locator: { schemaVersion: 1, format: 'txt', offset: 0 } }, book.contentHash))
  } finally { connection.close() }
  await workspace.publish(() => true); await workspace.cleanup()
  return { cache, file: (await cache.inspectPublished(book.id))! }
}
async function run(file: CacheFile, input: unknown = query, target = book) { return runSearchQueryWorker(workerFile, file, target, input) }

describe('真实只读查询线程', () => {
  it('首页无游标仍在 Main 绑定受信正文和事实指纹，拒绝索引线程返回的错模式或伪造摘要', async () => {
    const { file } = await publish(), faults = path.resolve('tests/fixtures/search-query-fault-worker.cjs')
    const genuine = await run(file, { ...query, navigation: true })
    expect(genuine.page.navigation?.contentHash).toBe(book.contentHash)
    const last = await run(file, { ...query, navigation: true, cursor: genuine.page.navigation!.lastCursor })
    expect(last.page.navigation).toMatchObject({ startIndex: 1, snapshotId: genuine.page.navigation!.snapshotId })
    const synthetic = (keyword: string, navigation = true) => runSearchQueryWorker(faults, file, book,
      { ...query, keyword, ...(navigation ? { navigation: true } : {}) })
    expect((await synthetic('nav-valid')).page.navigation?.startIndex).toBe(0)
    for (const mode of ['nav-wrong-hash', 'nav-wrong-snapshot', 'missing-navigation']) {
      await expect(synthetic(mode)).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    }
    await expect(synthetic('nav-valid', false)).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
  })
  it('返回有界片段及状态，分页正确，发布文件字节及目录内容不变', async () => {
    const { cache, file } = await publish(), before = await files.readFile(file.filename)
    const result = await run(file)
    expect((await runSearchStatusWorker(workerFile, file, book)).state).toBe('ready')
    expect(result.status.state).toBe('ready'); expect(result.page.total).toBe(2)
    expect(result.page.items[0].locator).toEqual({ schemaVersion: 1, format: 'txt', offset: 0 })
    const next = await run(file, { ...query, cursor: result.page.nextCursor })
    expect(next.page.items[0].matchOffset).toBe(5); expect(next.page.nextCursor).toBeNull()
    expect(await files.readFile(file.filename)).toEqual(before)
    expect(await files.readdir(cache.directory)).toEqual([`${book.id}.sqlite`])
  })

  it('过期正文 hash 与错误分页状态不混淆为零命中或存储故障', async () => {
    const { file } = await publish()
    const stale = await run(file, query, { ...book, contentHash: 'b'.repeat(64) })
    expect(stale.status).toMatchObject({ state: 'stale', staleReason: 'content-changed' })
    expect(stale.page).toMatchObject({ state: 'unavailable', total: null })
    await expect(run(file, { ...query, cursor: 'not-a-cursor' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
  })

  it('扫描大样本期间 Main 仍响应；可取消只读查询且不产生待清理 journal', async () => {
    const { cache, file } = await publish(createSpikeSample(2 * 1024 * 1024)), before = await files.readFile(file.filename)
    let ticks = 0
    const timer = setInterval(() => { ticks++ }, 5)
    try { expect((await run(file, { ...query, keyword: '阅' })).page.total).toBeGreaterThan(0) } finally { clearInterval(timer) }
    // Assert a heartbeat while the real worker is pending, not a minimum query duration.
    // A fast query can finish within six 5-ms ticks and must not fail for being faster.
    expect(ticks).toBeGreaterThan(0)
    const controller = new AbortController(), task = runSearchQueryWorker(workerFile, file, book, query, { signal: controller.signal })
    controller.abort()
    await expect(task).rejects.toMatchObject({ code: 'CANCELLED' })
    await expect(runSearchQueryWorker(workerFile, file, book, query, { signal: controller.signal })).rejects.toMatchObject({ code: 'CANCELLED' })
    // Exact native byte equality, not a multi-megabyte JS object traversal in the matcher.
    expect((await files.readFile(file.filename)).equals(before)).toBe(true)
    const changed = Buffer.from(before); changed[changed.length - 1] ^= 1
    expect(changed.equals(before)).toBe(false)
    expect(await files.readdir(cache.directory)).toEqual([`${book.id}.sqlite`])
    expect((await run(file)).page.state).toBe('ready')
  }, 30_000)

  it('线程缺失、同步启动失败及错误文件身份只返回固定错误，不泄露路径或关键词', async () => {
    const { file } = await publish()
    for (const launch of [() => runSearchQueryWorker(path.join(root, 'private-worker.cjs'), file, book, query),
      () => runSearchQueryWorker('private-worker.cjs', file, book, query),
      () => run({ ...file, identity: { ...file.identity, ino: file.identity.ino + 1n } as typeof file.identity })]) {
      await expect(launch()).rejects.toMatchObject({ code: 'STORAGE_FAILED', message: '搜索暂不可用，请重建索引后重试。' })
    }
  })

  it('拒绝文件硬链接与 sidecar，原缓存和未知文件均保留', async () => {
    const { file } = await publish(), before = await files.readFile(file.filename), linked = path.join(root, 'linked.sqlite')
    await files.link(file.filename, linked)
    await expect(run(file)).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    await files.unlink(linked)
    const sidecar = `${file.filename}-journal`
    await files.writeFile(sidecar, 'unknown journal')
    await expect(run(file)).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    expect(await files.readFile(sidecar, 'utf8')).toBe('unknown journal')
    expect(await files.readFile(file.filename)).toEqual(before)
  })

  it('拒绝被替换的 junction 父目录，不通过其读取缓存', async () => {
    const { cache, file } = await publish(), saved = path.join(root, 'saved-cache')
    await files.rename(cache.directory, saved); await files.symlink(saved, cache.directory, 'junction')
    await expect(run(file)).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    expect(await files.readdir(saved)).toEqual([`${book.id}.sqlite`])
  })

  it('路径正确但内容为事实数据库时只读拒绝，数据库字节不变', async () => {
    const { file } = await publish(), factsPath = path.join(root, 'facts.sqlite')
    const facts = new DatabaseConnection(factsPath, 1000, 'DELETE').open()
    try { migrateDatabase(facts, DATABASE_MIGRATIONS) } finally { facts.close() }
    const bytes = await files.readFile(factsPath)
    await files.writeFile(file.filename, bytes)
    await expect(run(file)).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    expect(await files.readFile(file.filename)).toEqual(bytes)
  })

  it('只读 Repository 不初始化空库、不允许写事务，关闭后拒绝访问', async () => {
    const empty = path.join(root, 'empty.sqlite'), writer = new DatabaseConnection(empty, 1000, 'DELETE').open()
    writer.close()
    const before = await files.readFile(empty), reader = new ReadOnlySearchConnection(empty)
    try {
      expect(() => new SearchRepository(reader, { readOnly: true })).toThrow('无法访问书库')
      expect(() => reader.transaction(() => undefined)).toThrow('无法访问书库')
    } finally { reader.close() }
    expect(() => reader.run(() => undefined)).toThrow('无法访问书库')
    expect(await files.readFile(empty)).toEqual(before)
  })

  it('查询线程消息严格限定字段，不接受额外正文/路径或任意错误代码', () => {
    expect(isQueryWorkerMessage({ type: 'failed', code: 'STORAGE_FAILED' })).toBe(true)
    expect(isQueryWorkerMessage({ type: 'failed', code: 'INVALID_REQUEST' })).toBe(true)
    for (const value of [null, [], { type: 'failed', code: 'FAILED' }, { type: 'failed', code: 'STORAGE_FAILED', path: 'private' },
      { type: 'result', page: {}, status: {} }, { type: 'other' }]) expect(isQueryWorkerMessage(value)).toBe(false)
  })

  it('Main 拒绝结构有效但与请求错配的响应、超出请求的页大小、重复和缺失终态', async () => {
    const { file } = await publish(), faults = path.resolve('tests/fixtures/search-query-fault-worker.cjs')
    for (const keyword of ['wrong-book', 'wrong-status', 'wrong-highlight', 'wrong-field', 'oversize-page', 'extra-text', 'duplicate', 'no-result']) {
      await expect(runSearchQueryWorker(faults, file, book, { ...query, keyword, filters: { fields: ['body'] } }))
        .rejects.toMatchObject({ code: 'STORAGE_FAILED', message: '搜索暂不可用，请重建索引后重试。' })
    }
  })
})
