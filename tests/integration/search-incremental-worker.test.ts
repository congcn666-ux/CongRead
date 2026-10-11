// @vitest-environment node
import { createHash, randomUUID } from 'node:crypto'
import * as files from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { build } from 'vite'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseConnection } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { BookImportService } from '../../src/main/services/book-import-service'
import { TaskCoordinator, type TaskExecutionContext } from '../../src/main/services/tasks/coordinator'
import { SearchCacheFiles } from '../../src/main/services/search/cache-files'
import { SearchRepository } from '../../src/main/services/search/repository'
import { ReadOnlySearchConnection } from '../../src/main/services/search/read-only-connection'
import { chunkTxtDocument } from '../../src/main/services/search/txt-chunks'
import { runIndexWorker } from '../../src/main/services/search/worker-client'
import { createIncrementalIndexProcessor, type IncrementalFactStamp, type IncrementalIndexSource } from '../../src/main/services/search/incremental-processor'
import type { SearchFieldUpdate } from '../../src/main/services/search/contracts'

const workerFile = path.resolve('.vite/test-incremental-worker/index.cjs')
beforeAll(async () => {
  await build({ configFile: false, logLevel: 'silent', build: { ssr: path.resolve('src/main/services/search/worker-entry.ts'),
    outDir: path.dirname(workerFile), emptyOutDir: true, rollupOptions: { output: { format: 'cjs', entryFileNames: 'index.cjs' } } } })
}, 30_000)
let root: string, userData: string, connection: DatabaseConnection
const coordinators: TaskCoordinator[] = []
beforeEach(async () => {
  root = await files.mkdtemp(path.join(tmpdir(), 'congread-incremental-worker-')); userData = path.join(root, 'data')
  await files.mkdir(userData)
  connection = new DatabaseConnection(path.join(userData, 'facts.sqlite')).open()
})
afterEach(async () => {
  for (const tasks of coordinators.splice(0)) { tasks.beginShutdown(); await tasks.waitForShutdown() }
  connection.close(); await files.rm(root, { recursive: true, force: true })
})
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
async function fixture() {
  const repositories = createSqliteRepositoryContext(connection), sourceFile = path.join(root, '原文.txt'), text = '阅读星河\n阅读星河🚀'
  await files.writeFile(sourceFile, text)
  const book = await new BookImportService(userData, repositories.library).import(sourceFile)
  const cache = await SearchCacheFiles.open(userData)
  const canonical = path.join(userData, 'books', book.id, 'content.txt')
  const current = (): IncrementalFactStamp => {
    const row = connection.database.prepare('SELECT id,format,title,content_hash,content_length FROM books WHERE id=?').get(book.id)
    if (!row) throw new Error('No current facts')
    return { bookId: String(row.id), format: 'txt', contentHash: String(row.content_hash), contentLength: Number(row.content_length), revision: hash(JSON.stringify(row)) }
  }
  const title = () => String(connection.database.prepare('SELECT title FROM books WHERE id=?').get(book.id)!.title)
  const source: IncrementalIndexSource = {
    capture: vi.fn(async (update: SearchFieldUpdate) => ({ facts: current(), documents: await Promise.all(update.fields.map(async (field) => ({ field,
      source: { id: field, bookId: book.id, text: field === 'body' ? await files.readFile(canonical, 'utf8') : field === 'title' ? title() : '',
        locator: { schemaVersion: 1 as const, format: 'txt' as const, offset: 0 } },
    }))) })),
    isCurrent: vi.fn((stamp) => { try { return current().revision === stamp.revision } catch { return false } }),
  }
  const publish = async (body: string, name: string) => {
    const workspace = await cache.create(book.id, current().contentHash), writable = new DatabaseConnection(workspace.filename, 1000, 'DELETE').open()
    try {
      function *chunks() {
        for (const [field, value] of [['body', body], ['title', name]] as const) yield *chunkTxtDocument({ id: field, bookId: book.id, text: value,
          locator: { schemaVersion: 1, format: 'txt', offset: 0 } }, current().contentHash, { field })
      }
      new SearchRepository(writable).replaceBook({ id: book.id, contentHash: current().contentHash }, chunks())
    } finally { writable.close() }
    await workspace.publish(() => true); await workspace.cleanup()
  }
  await publish(text, book.title)
  const inspect = async () => {
    const file = (await cache.inspectPublished(book.id))!, readonly = new ReadOnlySearchConnection(file.filename)
    try {
      const repository = new SearchRepository(readonly, { readOnly: true })
      return { file, generation: repository.getGeneration(), rows: readonly.run((db) => db.prepare('SELECT * FROM search_chunks ORDER BY id').all()) }
    } finally { readonly.close() }
  }
  const before = await inspect(), original = await files.readFile(sourceFile)
  const update = (fields: SearchFieldUpdate['fields'] = ['title']): SearchFieldUpdate => ({ bookId: book.id, contentHash: current().contentHash,
    expectedContentHash: book.contentHash, expectedGeneration: before.generation, fields })
  const execute = async (processor: ReturnType<typeof createIncrementalIndexProcessor>, input = update(),
    wrap: (context: TaskExecutionContext, tasks: TaskCoordinator, id: string) => TaskExecutionContext = (context) => context) => {
    const tasks = new TaskCoordinator(); coordinators.push(tasks)
    const id = randomUUID(); let failure: unknown
    tasks.enqueue({ id, type: 'index', execute: async (context) => {
      try { await processor(input, wrap(context, tasks, id)) } catch (error) { failure = error; throw error }
    } })
    await vi.waitFor(() => expect(['succeeded', 'failed', 'cancelled']).toContain(tasks.get(id)?.state), { timeout: 20_000 })
    return { failure, task: tasks.get(id)! }
  }
  const preserve = async () => {
    const now = await inspect()
    expect(now.file.identity.ino).toBe(before.file.identity.ino)
    expect(now.generation).toBe(before.generation); expect(now.rows).toEqual(before.rows)
    expect(await files.readdir(cache.directory)).toEqual([`${book.id}.sqlite`])
    expect(await files.readFile(sourceFile)).toEqual(original)
  }
  const renameFact = (value: string) => connection.database.prepare('UPDATE books SET title=? WHERE id=?').run(value, book.id)
  return { book, source, sourceFile, canonical, current, publish, inspect, before, update, execute, preserve, renameFact }
}

describe('SEARCH-CORE-05B2 真实增量线程', () => {
  it('提交后的标题变更只替换工作副本对应字段，进度完成且事实/原文不被写入', async () => {
    const f = await fixture(); f.renameFact('更新后的标题')
    const facts = connection.database.prepare('SELECT * FROM books').all(), beforeCanonical = await files.readFile(f.canonical)
    const result = await f.execute(createIncrementalIndexProcessor(userData, workerFile, f.source))
    expect(result.task.state).toBe('succeeded'); expect(result.failure).toBeUndefined()
    const now = await f.inspect()
    expect(now.file.identity.ino).not.toBe(f.before.file.identity.ino)
    expect(now.generation).not.toBe(f.before.generation)
    expect(now.rows.filter((row) => row.field === 'body')).toEqual(f.before.rows.filter((row) => row.field === 'body'))
    expect(now.rows.find((row) => row.field === 'title')?.body).toBe('更新后的标题')
    expect(connection.database.prepare('SELECT * FROM books').all()).toEqual(facts)
    expect(await files.readFile(f.canonical)).toEqual(beforeCanonical)
    expect(await files.readFile(f.sourceFile, 'utf8')).toBe('阅读星河\n阅读星河🚀')
  })
  it('正文变化核对新 hash、完整长度及分块，只保留其他元数据字段', async () => {
    const f = await fixture(), text = '新正文跨块词' + 'x'.repeat(4095) + '跨块词🚀'
    await files.writeFile(f.canonical, text)
    connection.database.prepare('UPDATE books SET content_hash=?,content_length=? WHERE id=?').run(hash(text), text.length, f.book.id)
    const result = await f.execute(createIncrementalIndexProcessor(userData, workerFile, f.source), f.update(['body']))
    expect(result.task.state).toBe('succeeded')
    const now = await f.inspect()
    expect(now.rows.filter((row) => row.field === 'title')).toEqual(f.before.rows.filter((row) => row.field === 'title'))
    expect(now.rows.filter((row) => row.field === 'body').map((row) => String(row.body).slice(0, Number(row.owned_length))).join('')).toBe(text)
    expect(await files.readFile(f.sourceFile, 'utf8')).toBe('阅读星河\n阅读星河🚀')
  })
  it('空字段集合表示删除来源，不删除正文或其他字段', async () => {
    const f = await fixture()
    vi.mocked(f.source.capture).mockResolvedValueOnce({ facts: f.current(), documents: [] })
    const result = await f.execute(createIncrementalIndexProcessor(userData, workerFile, f.source))
    expect(result.task.state).toBe('succeeded')
    expect((await f.inspect()).rows.map((row) => row.field)).toEqual(['body'])
  })
  it.each(['after-worker', 'commit-gate'] as const)('事实在 %s 改变时拒绝结果，旧索引保留', async (phase) => {
    const f = await fixture(); f.renameFact('待计算标题')
    let checks = 0
    const original = vi.mocked(f.source.isCurrent).getMockImplementation()!
    vi.mocked(f.source.isCurrent).mockImplementation((stamp) => {
      if (++checks === (phase === 'after-worker' ? 3 : 4)) f.renameFact('更晚提交的标题')
      return original(stamp)
    })
    const result = await f.execute(createIncrementalIndexProcessor(userData, workerFile, f.source))
    expect(result.task.state).toBe('failed')
    expect(result.failure).toMatchObject({ code: 'CANCELLED' })
    await f.preserve()
    expect(connection.database.prepare('SELECT title FROM books').get()?.title).toBe('更晚提交的标题')
  })
  it('源在计算完成前被原子重建时拒绝旧增量，不覆盖较新快照', async () => {
    const f = await fixture(); f.renameFact('增量标题')
    const result = await f.execute(createIncrementalIndexProcessor(userData, workerFile, f.source, {
      runWorker: async (...args) => { await runIndexWorker(...args); await f.publish('较新的正文', '较新的标题') },
    }))
    expect(result.task.state).toBe('failed')
    const now = await f.inspect()
    expect(now.rows.map((row) => row.body)).toEqual(['较新的正文', '较新的标题'])
    expect(await files.readdir(path.join(userData, 'search-cache'))).toEqual([`${f.book.id}.sqlite`])
  })
  it('真实任务计算期取消不发布半份结果，后续重试仍可成功', async () => {
    const f = await fixture(); f.renameFact('取消后重试标题')
    const processor = createIncrementalIndexProcessor(userData, workerFile, f.source)
    const cancelled = await f.execute(processor, f.update(), (context, tasks, id) => ({ ...context,
      reportProgress: (value) => { const accepted = context.reportProgress(value); tasks.cancel(id); return accepted },
    }))
    expect(cancelled.task.state).toBe('cancelled'); await f.preserve()
    expect((await f.execute(processor)).task.state).toBe('succeeded')
  })
  it.each(['old-generation', 'old-hash', 'body-hash', 'wrong-field', 'out-of-bounds', 'duplicate-source'] as const)('拒绝 %s 并保留旧索引', async (mode) => {
    const f = await fixture(); f.renameFact('安全标题')
    let update = f.update()
    if (mode === 'old-generation') update = { ...update, expectedGeneration: 'obsolete' }
    else if (mode === 'old-hash') update = { ...update, expectedContentHash: 'f'.repeat(64) }
    else {
      const snapshot = await f.source.capture(update, new AbortController().signal)
      let documents = snapshot.documents
      if (mode === 'body-hash') {
        update = f.update(['body']); const text = 'x'.repeat(f.book.contentLength)
        documents = [{ field: 'body', source: { id: 'body', bookId: f.book.id, text, locator: { schemaVersion: 1, format: 'txt', offset: 0 } } }]
      } else if (mode === 'wrong-field') documents = [{ ...documents[0]!, field: 'note' }]
      else if (mode === 'out-of-bounds') documents = [{ ...documents[0]!, source: { ...documents[0]!.source,
        locator: { schemaVersion: 1, format: 'txt', offset: f.book.contentLength + 1 } } }]
      else documents = [...documents, ...documents]
      vi.mocked(f.source.capture).mockResolvedValueOnce({ ...snapshot, documents })
    }
    const result = await f.execute(createIncrementalIndexProcessor(userData, workerFile, f.source), update)
    expect(result.task.state).toBe('failed'); await f.preserve()
  })
  it.each(['missing', 'sync-failure', 'cancelled-then-complete'] as const)('线程 %s 不泄露原异常，旧快照可读', async (mode) => {
    const f = await fixture()
    const entry = mode === 'missing' ? path.join(root, 'private-worker.cjs') : mode === 'sync-failure' ? 'private-worker.cjs'
      : path.resolve('tests/fixtures/index-cancelled-then-complete.cjs')
    const result = await f.execute(createIncrementalIndexProcessor(userData, entry, f.source))
    expect(result.task.state).toBe('failed')
    expect(result.failure).toMatchObject({ code: 'STORAGE_FAILED', message: '搜索索引构建失败，可稍后重试。' })
    expect(JSON.stringify(result.task)).not.toMatch(/private|原文|标题/)
    await f.preserve()
  })
  it('同步事实检查不接受 Promise 冒充 true，关闭前已取消则不读取事实', async () => {
    const f = await fixture()
    vi.mocked(f.source.isCurrent).mockReturnValueOnce(Promise.resolve(true) as never)
    const superseded = await f.execute(createIncrementalIndexProcessor(userData, workerFile, f.source))
    expect(superseded.task.state).toBe('failed')
    expect(superseded.failure).toMatchObject({ code: 'CANCELLED' })
    await f.preserve()
    vi.mocked(f.source.capture).mockClear()
    const controller = new AbortController(); controller.abort()
    await expect(createIncrementalIndexProcessor(userData, workerFile, f.source)(f.update(), { signal: controller.signal,
      reportProgress: () => false, enterCommit: () => false, enterFinalize: () => false })).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(f.source.capture).not.toHaveBeenCalled()
  })
  it.each(['missing-cache', 'unsupported-format', 'invalid-revision', 'too-many-documents'] as const)('拒绝 %s，不改变事实或发布半份缓存', async (mode) => {
    const f = await fixture()
    if (mode === 'missing-cache') await files.unlink(f.before.file.filename)
    else {
      const snapshot = await f.source.capture(f.update(), new AbortController().signal)
      if (mode === 'unsupported-format') vi.mocked(f.source.capture).mockResolvedValueOnce({ ...snapshot, facts: { ...snapshot.facts, format: 'pdf' } as never })
      else if (mode === 'invalid-revision') vi.mocked(f.source.capture).mockResolvedValueOnce({ ...snapshot, facts: { ...snapshot.facts, revision: 'bad' } })
      else vi.mocked(f.source.capture).mockResolvedValueOnce({ ...snapshot, documents: Array(65_537).fill(snapshot.documents[0]) })
    }
    const facts = connection.database.prepare('SELECT * FROM books').all()
    const result = await f.execute(createIncrementalIndexProcessor(userData, workerFile, f.source))
    expect(result.task.state).toBe('failed')
    expect(connection.database.prepare('SELECT * FROM books').all()).toEqual(facts)
    if (mode === 'missing-cache') expect(await files.readdir(path.join(userData, 'search-cache'))).toEqual([])
    else await f.preserve()
  })
})
