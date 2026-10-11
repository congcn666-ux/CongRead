// @vitest-environment node
import * as files from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { build } from 'vite'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Book } from '../../src/shared/models'
import { DatabaseConnection } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { BookImportService } from '../../src/main/services/book-import-service'
import { TaskCoordinator, type TaskExecutionContext } from '../../src/main/services/tasks/coordinator'
import { SearchMaintenance } from '../../src/main/services/search/maintenance'
import { SearchCacheFiles } from '../../src/main/services/search/cache-files'
import { createIndexProcessor } from '../../src/main/services/search/index-processor'
import { verifyPublishedSearchCache } from '../../src/main/services/search/verify-cache'

const workerFile = path.resolve('.vite/test-maintenance/index.cjs')
beforeAll(async () => {
  await build({ configFile: false, logLevel: 'silent', build: { ssr: path.resolve('src/main/services/search/worker-entry.ts'),
    outDir: path.dirname(workerFile), emptyOutDir: true, rollupOptions: { output: { format: 'cjs', entryFileNames: 'index.cjs' } } } })
}, 30_000)
let root: string, userData: string, connection: DatabaseConnection, tasks: TaskCoordinator, maintenance: SearchMaintenance
beforeEach(async () => {
  root = await files.mkdtemp(path.join(tmpdir(), 'congread-maintenance-')); userData = path.join(root, 'data'); await files.mkdir(userData)
  connection = new DatabaseConnection(path.join(userData, 'facts.sqlite'), 1000, 'DELETE').open(); tasks = new TaskCoordinator()
})
afterEach(async () => { maintenance?.dispose(); await tasks.beginShutdown(); connection.close(); await files.rm(root, { recursive: true, force: true }) })
const immediate = (): TaskExecutionContext => ({ signal: new AbortController().signal, reportProgress: () => true, enterCommit: () => true, enterFinalize: () => true })
async function fixture(count = 1) {
  const library = createSqliteRepositoryContext(connection).library, books: Book[] = []
  for (let index = 0; index < count; index++) {
    const source = path.join(root, `原书${index}.txt`); await files.writeFile(source, `独立阅读正文${index}🚀\n搜索词`)
    books.push(await new BookImportService(userData, library).import(source))
  }
  maintenance = new SearchMaintenance(userData, library, workerFile, tasks)
  const cache = await SearchCacheFiles.open(userData)
  const publish = async (index: number) => {
    const book = books[index]!
    await createIndexProcessor(userData, library, workerFile)({ bookId: book.id, contentHash: book.contentHash }, immediate())
  }
  const filename = (index: number) => path.join(cache.directory, `${books[index]!.id}.sqlite`)
  return { library, books, cache, publish, filename }
}

describe('SEARCH-CORE-06C2A 真实维护线程', () => {
  it.each(['missing', 'garbage', 'ready', 'postings', 'stale-title'] as const)('自动检查 %s，只有需要时重建，旧字节保留且不写事实/原书', async (state) => {
    const f = await fixture(), book = f.books[0]!, filename = f.filename(0)
    if (state === 'garbage') await files.writeFile(filename, '不可丢失的旧缓存')
    else if (state !== 'missing') {
      await f.publish(0)
      if (state === 'postings') {
        const writer = new DatabaseConnection(filename, 1000, 'DELETE').open()
        try { writer.database.exec("INSERT INTO search_fts(search_fts,rowid,body) SELECT 'delete',id,body FROM search_chunks") } finally { writer.close() }
      } else if (state === 'stale-title') connection.database.prepare('UPDATE books SET title=? WHERE id=?').run('新的当前标题', book.id)
    }
    const before = await files.readFile(filename).catch(() => null), identity = await files.stat(filename, { bigint: true }).catch(() => null)
    const factBytes = await files.readFile(connection.filename), original = await files.readFile(path.join(root, '原书0.txt'))
    const progress: number[] = []
    tasks.subscribe((snapshots) => { if (snapshots[0]) progress.push(snapshots[0].completedUnits) })
    expect(await maintenance.startAll().done).toEqual({ state: 'completed', visited: 1, succeeded: 1, failed: 0, unsupported: 0, cancelled: 0 })
    expect(tasks.list()[0]).toMatchObject({ state: 'succeeded', completedUnits: 9, totalUnits: 9 })
    expect(progress).toEqual([...progress].sort((a, b) => a - b))
    expect(await verifyPublishedSearchCache(userData, workerFile, f.library.getIndexFactSnapshot(book.id), new AbortController().signal)).not.toBeNull()
    const retained = (await files.readdir(f.cache.directory)).filter((name) => name.endsWith('.retained'))
    expect(retained).toHaveLength(state === 'missing' || state === 'ready' ? 0 : 1)
    if (retained.length) expect(await files.readFile(path.join(f.cache.directory, retained[0]!, 'index.sqlite'))).toEqual(before)
    if (state === 'ready') expect((await files.stat(filename, { bigint: true })).ino).toBe(identity!.ino)
    expect(await files.readFile(connection.filename)).toEqual(factBytes)
    expect(await files.readFile(path.join(root, '原书0.txt'))).toEqual(original)
    expect(await files.readFile(path.join(userData, 'books', book.id, 'content.txt'))).toEqual(original)
  })
  it('单书坏正文不终止全库，回收站书籍仍检查，未支持格式独立计数', async () => {
    const f = await fixture(4), bad = f.books[0]!, deleted = f.books[1]!, unsupported = f.books[2]!
    await files.writeFile(f.filename(0), '坏书旧缓存')
    await files.writeFile(path.join(userData, 'books', bad.id, 'content.txt'), '被外部改写')
    connection.database.prepare('UPDATE books SET deleted_at=? WHERE id=?').run('2026-10-12T00:00:00.000Z', deleted.id)
    connection.transaction((db) => {
      db.prepare('DELETE FROM reading_progress WHERE book_id=?').run(unsupported.id)
      db.prepare("UPDATE books SET format='pdf' WHERE id=?").run(unsupported.id)
    })
    const before = await files.readFile(connection.filename)
    expect(await maintenance.startAll().done).toEqual({ state: 'completed', visited: 4, succeeded: 2, failed: 1, unsupported: 1, cancelled: 0 })
    expect(await files.readFile(f.filename(0), 'utf8')).toBe('坏书旧缓存')
    expect(await verifyPublishedSearchCache(userData, workerFile, f.library.getIndexFactSnapshot(deleted.id), new AbortController().signal)).not.toBeNull()
    expect(await files.stat(f.filename(2)).catch(() => null)).toBeNull()
    expect(await files.readFile(connection.filename)).toEqual(before)
  })
  it('无法确认的 sidecar 只使该书失败，其他书完成，未知文件不动', async () => {
    const f = await fixture(2); await f.publish(0)
    const before = await files.readFile(f.filename(0)), sidecar = f.filename(0) + '-wal'
    await files.writeFile(sidecar, '未知事务日志')
    expect(await maintenance.startAll().done).toMatchObject({ state: 'completed', visited: 2, succeeded: 1, failed: 1 })
    expect(await files.readFile(sidecar, 'utf8')).toBe('未知事务日志')
    expect(await files.readFile(f.filename(0))).toEqual(before)
    expect((await files.readdir(f.cache.directory)).some((name) => name.endsWith('.retained'))).toBe(false)
  })
  it.each(['check', 'build'] as const)('真实 %s 线程取消后不处理下一本，保留旧缓存并可重试', async (phase) => {
    const f = await fixture(2)
    for (let index = 0; index < 2; index++) {
      if (phase === 'check') await f.publish(index)
      else await files.writeFile(f.filename(index), '旧损坏字节')
    }
    const before = await Promise.all([files.readFile(f.filename(0)), files.readFile(f.filename(1))])
    const batch = maintenance.startAll(phase === 'check' ? 'check' : 'rebuild')
    const unsubscribe = tasks.subscribe((snapshots) => {
      if (snapshots.some((task) => task.state === 'running' && task.completedUnits === (phase === 'check' ? 1 : 4))) batch.cancel()
    })
    expect(await batch.done).toMatchObject({ state: 'cancelled', visited: 1, cancelled: 1 })
    unsubscribe()
    expect(await files.readFile(f.filename(0))).toEqual(before[0]); expect(await files.readFile(f.filename(1))).toEqual(before[1])
    expect((await files.readdir(f.cache.directory)).filter((name) => name.endsWith('.tmp'))).toEqual([])
    expect(await maintenance.startAll().done).toMatchObject({ state: 'completed', visited: 2, succeeded: 2 })
  })
})
