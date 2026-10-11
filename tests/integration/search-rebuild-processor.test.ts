// @vitest-environment node
import { randomUUID } from 'node:crypto'
import * as files from 'node:fs/promises'
import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { build } from 'vite'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseConnection } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { BookImportService } from '../../src/main/services/book-import-service'
import { LibraryRepository } from '../../src/main/services/library-repository'
import type { LibraryRepositoryContract } from '../../src/main/services/repository-contracts'
import { TaskCoordinator, type TaskExecutionContext } from '../../src/main/services/tasks/coordinator'
import { SearchCacheFiles, SearchCacheWorkspace } from '../../src/main/services/search/cache-files'
import { createIndexProcessor } from '../../src/main/services/search/index-processor'
import { createRebuildIndexProcessor } from '../../src/main/services/search/rebuild-processor'
import { verifyPublishedSearchCache } from '../../src/main/services/search/verify-cache'
import { runIndexWorker } from '../../src/main/services/search/worker-client'

const workerFile = path.resolve('.vite/test-rebuild-processor/index.cjs')
beforeAll(async () => {
  await build({ configFile: false, logLevel: 'silent', build: { ssr: path.resolve('src/main/services/search/worker-entry.ts'),
    outDir: path.dirname(workerFile), emptyOutDir: true, rollupOptions: { output: { format: 'cjs', entryFileNames: 'index.cjs' } } } })
}, 30_000)
let root: string, userData: string, connection: DatabaseConnection | undefined
const coordinators: TaskCoordinator[] = []
beforeEach(async () => {
  root = await files.mkdtemp(path.join(tmpdir(), 'congread-rebuild-processor-')); userData = path.join(root, 'data')
  await files.mkdir(userData)
})
afterEach(async () => {
  vi.restoreAllMocks()
  for (const tasks of coordinators.splice(0)) { tasks.beginShutdown(); await tasks.waitForShutdown() }
  connection?.close(); connection = undefined
  await files.rm(root, { recursive: true, force: true })
})
const immediate = (): TaskExecutionContext => ({ signal: new AbortController().signal, reportProgress: () => true,
  enterCommit: () => true, enterFinalize: () => true })
async function fixture(kind: 'json' | 'sqlite', state: 'missing' | 'garbage' | 'ready' | 'postings' = 'garbage') {
  let library: LibraryRepositoryContract
  if (kind === 'json') library = new LibraryRepository(userData)
  else { connection = new DatabaseConnection(path.join(userData, 'facts.sqlite'), 1000, 'DELETE').open(); library = createSqliteRepositoryContext(connection).library }
  const source = path.join(root, 'original.txt'); await files.writeFile(source, '原始正文🚀\n可搜索内容')
  const service = new BookImportService(userData, library), book = await service.import(source)
  const cache = await SearchCacheFiles.open(userData), filename = path.join(cache.directory, `${book.id}.sqlite`)
  const publish = async () => createIndexProcessor(userData, library, workerFile, { force: true })({ bookId: book.id, contentHash: book.contentHash }, immediate())
  if (state === 'garbage') await files.writeFile(filename, '旧缓存损坏，必须保留')
  else if (state !== 'missing') {
    await publish()
    if (state === 'postings') {
      const writer = new DatabaseConnection(filename, 1000, 'DELETE').open()
      try { writer.database.exec("INSERT INTO search_fts(search_fts,rowid,body) SELECT 'delete',id,body FROM search_chunks") } finally { writer.close() }
    }
  }
  const previous = await cache.inspectRepairTarget(book.id), before = await files.readFile(filename).catch(() => null)
  const canonical = path.join(userData, 'books', book.id, 'content.txt'), content = await files.readFile(canonical)
  const factFile = path.join(userData, kind === 'json' ? 'library.json' : 'facts.sqlite'), facts = await files.readFile(factFile)
  const mutateTitle = (title: string) => {
    if (kind === 'sqlite') connection!.database.prepare('UPDATE books SET title=? WHERE id=?').run(title, book.id)
    else writeFileSync(factFile, JSON.stringify({ schemaVersion: 1, books: [{ ...book, title }] }))
  }
  const execute = async (processor = createRebuildIndexProcessor(userData, library, workerFile),
    wrap: (context: TaskExecutionContext, tasks: TaskCoordinator, id: string) => TaskExecutionContext = (context) => context,
    job = { bookId: book.id, contentHash: book.contentHash }) => {
    const tasks = new TaskCoordinator(), id = randomUUID(); coordinators.push(tasks)
    let failure: unknown
    tasks.enqueue({ id, type: 'index', execute: async (context) => {
      try { await processor(job, wrap(context, tasks, id)) } catch (error) { failure = error; throw error }
    } })
    await vi.waitFor(() => expect(['succeeded', 'failed', 'cancelled']).toContain(tasks.get(id)?.state), { timeout: 20_000 })
    return { failure, task: tasks.get(id)! }
  }
  const preserve = async () => {
    expect(await files.readFile(filename).catch(() => null)).toEqual(before)
    expect(await files.readFile(canonical)).toEqual(content)
    expect(await files.readFile(source)).toEqual(content)
  }
  return { library, book, cache, filename, previous, before, source, canonical, content, factFile, facts, mutateTitle, execute, preserve, publish }
}

describe.each(['json', 'sqlite'] as const)('%s 当前事实单书重建', (kind) => {
  it.each(['missing', 'garbage', 'ready', 'postings'] as const)('从 %s 构建并验证新索引，只发布完整结果，事实/正文/原书均不变', async (state) => {
    const f = await fixture(kind, state), progress: number[] = []
    const result = await f.execute(undefined, (context) => ({ ...context,
      reportProgress: (value) => { progress.push(value.completedUnits); return context.reportProgress(value) },
    }))
    expect(result.task.state).toBe('succeeded'); expect(result.failure).toBeUndefined()
    expect(result.task).toMatchObject({ completedUnits: 6, totalUnits: 6 })
    expect(progress[0]).toBe(0); expect(progress.at(-1)).toBe(6)
    expect(await verifyPublishedSearchCache(userData, workerFile, f.book, new AbortController().signal)).not.toBeNull()
    const names = await files.readdir(f.cache.directory), retained = names.filter((name) => name.endsWith('.retained'))
    expect(retained).toHaveLength(state === 'missing' ? 0 : 1)
    if (f.before) expect(await files.readFile(path.join(f.cache.directory, retained[0]!, 'index.sqlite'))).toEqual(f.before)
    expect(await files.readFile(f.factFile)).toEqual(f.facts)
    expect(await files.readFile(f.canonical)).toEqual(f.content)
    expect(await files.readFile(f.source)).toEqual(f.content)
    expect(await f.library.get(f.book.id)).toEqual(f.book)
    expect(names).toHaveLength(state === 'missing' ? 1 : 2)
  })
  it.each(['built', 'verified', 'gate'] as const)('事实在 %s 后变化则拒绝，旧缓存与新事实保留', async (phase) => {
    const f = await fixture(kind), run = vi.fn(async (...args: Parameters<typeof runIndexWorker>) => {
      await runIndexWorker(...args)
      if (run.mock.calls.length === (phase === 'built' ? 1 : 2) && phase !== 'gate') f.mutateTitle('更晚的事实标题')
    })
    if (phase === 'gate') {
      const original = SearchCacheWorkspace.prototype.publishRepair
      vi.spyOn(SearchCacheWorkspace.prototype, 'publishRepair').mockImplementation(function (this: SearchCacheWorkspace, gate, ...args) {
        return original.call(this, () => { f.mutateTitle('更晚的事实标题'); return gate() }, ...args)
      })
    }
    const result = await f.execute(createRebuildIndexProcessor(userData, f.library, workerFile, { runWorker: run }))
    expect(result.task.state).toBe('failed'); expect(result.failure).toMatchObject({ code: 'CANCELLED' })
    await f.preserve(); expect((await f.library.get(f.book.id)).title).toBe('更晚的事实标题')
  })
  it.each(['build', 'integrity'] as const)('真实线程 %s 阶段取消，保留旧缓存，重试仍成功', async (phase) => {
    const f = await fixture(kind)
    let building = false
    const processor = createRebuildIndexProcessor(userData, f.library, workerFile, { runWorker: async (...args) => {
      building = true
      try { await runIndexWorker(...args) } finally { building = false }
    } })
    const result = await f.execute(processor, (context, tasks, id) => ({ ...context, reportProgress: (value) => {
      const accepted = context.reportProgress(value)
      if ((phase === 'build' && building && value.completedUnits === 1) || phase === 'integrity' && value.completedUnits === 4) tasks.cancel(id)
      return accepted
    } }))
    expect(result.task.state).toBe('cancelled'); await f.preserve()
    expect((await f.execute()).task.state).toBe('succeeded')
  })
  it('较新索引在检查后发布，旧修复不覆盖较新快照', async () => {
    const f = await fixture(kind, 'ready'); let calls = 0
    const result = await f.execute(createRebuildIndexProcessor(userData, f.library, workerFile, { runWorker: async (...args) => {
      await runIndexWorker(...args); if (++calls === 2) await f.publish()
    } }))
    expect(result.task.state).toBe('failed')
    expect((await f.cache.inspectPublished(f.book.id))!.identity.ino).not.toBe(f.previous!.identity.ino)
    expect((await files.readdir(f.cache.directory)).filter((name) => name.endsWith('.retained'))).toEqual([])
    expect(await verifyPublishedSearchCache(userData, workerFile, f.book, new AbortController().signal)).not.toBeNull()
  })
  it.each(['worker', 'body', 'sidecar', 'old-job', 'bad-id'] as const)('%s 失败不修改事实或丢失旧缓存', async (mode) => {
    const f = await fixture(kind)
    if (mode === 'body') await files.writeFile(f.canonical, 'x'.repeat(f.book.contentLength))
    else if (mode === 'sidecar') await files.writeFile(f.filename + '-wal', 'unknown')
    const job = { bookId: mode === 'bad-id' ? '../escape' : f.book.id, contentHash: mode === 'old-job' ? 'f'.repeat(64) : f.book.contentHash }
    const result = await f.execute(createRebuildIndexProcessor(userData, f.library, mode === 'worker' ? path.join(root, 'missing-worker.cjs') : workerFile), undefined, job)
    expect(result.task.state).toBe('failed')
    expect(await files.readFile(f.filename)).toEqual(f.before)
    expect(await files.readFile(f.factFile)).toEqual(f.facts)
    expect(await files.readFile(f.source)).toEqual(f.content)
    if (mode === 'sidecar') expect(await files.readFile(f.filename + '-wal', 'utf8')).toBe('unknown')
  })
  it('阅读进度变化不改变正文/标题 revision，不迫使重建失败', async () => {
    const f = await fixture(kind), before = f.library.getIndexFactSnapshot(f.book.id); let calls = 0
    const result = await f.execute(createRebuildIndexProcessor(userData, f.library, workerFile, { runWorker: async (...args) => {
      await runIndexWorker(...args); if (++calls === 1) await f.library.updateProgress(f.book.id, 3)
    } }))
    expect(result.task.state).toBe('succeeded')
    expect(f.library.getIndexFactSnapshot(f.book.id).revision).toBe(before.revision)
    expect((await f.library.get(f.book.id)).progress.anchorOffset).toBe(3)
  })
  it('生成的新缓存 postings 被故障篡改时，验证阶段拒绝发布，旧缓存保留', async () => {
    const f = await fixture(kind); let calls = 0
    const result = await f.execute(createRebuildIndexProcessor(userData, f.library, workerFile, { runWorker: async (...args) => {
      await runIndexWorker(...args)
      if (++calls === 1) {
        const writer = new DatabaseConnection(args[1].filename, 1000, 'DELETE').open()
        try { writer.database.exec("INSERT INTO search_fts(search_fts,rowid,body) SELECT 'delete',id,body FROM search_chunks") }
        finally { writer.close() }
      }
    } }))
    expect(result.task.state).toBe('failed'); expect(result.failure).toMatchObject({ code: 'STORAGE_FAILED' })
    await f.preserve()
    expect(await files.readdir(f.cache.directory)).toEqual([`${f.book.id}.sqlite`])
  })
  it('开始前取消不读取事实或分配工作副本', async () => {
    const f = await fixture(kind), capture = vi.spyOn(f.library, 'getIndexFactSnapshot'), controller = new AbortController()
    controller.abort()
    await expect(createRebuildIndexProcessor(userData, f.library, workerFile)({ bookId: f.book.id, contentHash: f.book.contentHash },
      { ...immediate(), signal: controller.signal })).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(capture).not.toHaveBeenCalled(); await f.preserve()
  })
})

it('未知格式保留事实与旧缓存，不伪造 TXT 重建', async () => {
  const f = await fixture('sqlite')
  connection!.transaction((database) => {
    database.prepare('DELETE FROM reading_progress WHERE book_id=?').run(f.book.id)
    database.prepare("UPDATE books SET format='pdf' WHERE id=?").run(f.book.id)
  })
  const before = await files.readFile(f.factFile)
  const result = await f.execute()
  expect(result.task.state).toBe('failed'); expect(result.failure).toMatchObject({ code: 'UNSUPPORTED_FILE' })
  expect(await files.readFile(f.factFile)).toEqual(before); await f.preserve()
})
