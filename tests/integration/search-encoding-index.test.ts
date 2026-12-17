// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, renameSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { build } from 'vite'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { DatabaseConnection } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { BookImportService } from '../../src/main/services/book-import-service'
import { analyzeTxtChapters } from '../../src/main/services/chapters/outline'
import { SearchCacheFiles } from '../../src/main/services/search/cache-files'
import { captureChapterSearchSources } from '../../src/main/services/search/chapter-sources'
import { recoverEncodingIndex, withEncodingIndex } from '../../src/main/services/search/encoding-index'
import { verifyPublishedSearchCache } from '../../src/main/services/search/verify-cache'

const worker = path.resolve('.vite/test-encoding-index/index.cjs')
beforeAll(async () => {
  await build({ configFile: false, logLevel: 'silent', build: { ssr: path.resolve('src/main/services/search/worker-entry.ts'),
    outDir: path.dirname(worker), emptyOutDir: true, rollupOptions: { output: { format: 'cjs', entryFileNames: 'index.cjs' } } } })
}, 30_000)

let root: string, connection: DatabaseConnection
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'congread-encoding-index-'))
  connection = new DatabaseConnection(path.join(root, 'facts.sqlite'), 1000, 'DELETE').open()
})
afterEach(async () => {
  connection.close()
  await rm(root, { recursive: true, force: true })
})

async function fixture() {
  const context = createSqliteRepositoryContext(connection), signal = new AbortController().signal
  const text = '第一章 开篇\n\n初次相遇🚀\n\n第二章 归来\n\n多语言正文\n'
  const source = path.join(root, '原书.txt')
  await writeFile(source, text)
  const book = await new BookImportService(root, context.library).import(source)
  const directory = path.join(root, 'books', book.id, '.encoding-abcdef'), filename = path.join(directory, 'content.txt')
  await mkdir(directory)
  await writeFile(filename, text)
  const cache = await SearchCacheFiles.open(root), destination = path.join(cache.directory, book.id + '.sqlite')
  const input = { filename, book, outline: analyzeTxtChapters(text), generation: randomUUID(), marks: [], signal }
  const publish = () => withEncodingIndex(root, worker, input, swap => swap())
  return { context, input, cache, destination, publish }
}

it('预构建包含可见章节，修订号与正式 SQLite 目录完全一致，切换时暂停读者进入', async () => {
  const { context, input, cache } = await fixture()
  const { book, outline, generation, signal } = input
  expect(outline.chapters).toHaveLength(2)
  context.chapters.replace({ bookId: book.id, contentHash: book.contentHash, expectedGeneration: null, outline, generation })
  connection.database.prepare('UPDATE chapters SET hidden=1 WHERE book_id=? AND sort_order=0').run(book.id)
  const chapters = captureChapterSearchSources(context.chapters, book.id)
  expect(chapters.documents).toHaveLength(1)
  const result = await withEncodingIndex(root, worker, { ...input, hiddenOffsets: new Set([0]) }, swap => {
    expect(cache.tryReadPublished(book.id)).toBeNull()
    swap()
    return generation
  })
  expect(result).toBe(generation)
  expect(await verifyPublishedSearchCache(root, worker, book, signal, undefined, chapters)).not.toBeNull()
  expect(await readdir(cache.directory)).toEqual([book.id + '.sqlite'])
})

it.each([true, false])('SQL 延迟外键约束在 COMMIT 失败，恢复原索引状态（原缓存存在 %s）', async existing => {
  const { input, cache, destination, publish } = await fixture()
  if (existing) await publish()
  const before = await cache.inspectPublished(input.book.id)
  connection.database.exec('CREATE TABLE deferred_check (id TEXT REFERENCES books(id) DEFERRABLE INITIALLY DEFERRED)')
  let swapped = false
  await expect(withEncodingIndex(root, worker, { ...input, generation: randomUUID() }, swap => connection.transaction(db => {
    db.prepare('INSERT INTO deferred_check VALUES (?)').run(randomUUID())
    swap()
    swapped = lstatSync(destination, { bigint: true }).ino !== before?.identity.ino
  }))).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
  expect(swapped).toBe(true)
  expect((await cache.inspectPublished(input.book.id))?.identity.ino).toBe(before?.identity.ino)
  expect(await readdir(cache.directory)).toEqual(existing ? [input.book.id + '.sqlite'] : [])
})

it('临时正文等长篡改时 Worker 在进入事务前拒绝，保留旧索引', async () => {
  const { input, cache, destination, publish } = await fixture()
  await publish()
  const bytes = await readFile(destination), commit = vi.fn()
  await writeFile(input.filename, 'x'.repeat(input.book.contentLength))
  await expect(withEncodingIndex(root, worker, input, commit)).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
  expect(commit).not.toHaveBeenCalled()
  expect(await readFile(destination)).toEqual(bytes)
  expect(await readdir(cache.directory)).toEqual([input.book.id + '.sqlite'])
})

it('等待旧索引读者时可取消，释放锁后仍可重试', async () => {
  const { input, cache, destination, publish } = await fixture()
  await publish()
  const bytes = await readFile(destination), release = cache.tryReadPublished(input.book.id)!
  const controller = new AbortController(), commit = vi.fn()
  const waiting = withEncodingIndex(root, worker, { ...input, signal: controller.signal }, commit)
  try {
    await vi.waitFor(() => {
      const probe = cache.tryReadPublished(input.book.id)
      probe?.()
      expect(probe).toBeNull()
    }, { timeout: 10_000 })
    controller.abort()
    await expect(waiting).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(commit).not.toHaveBeenCalled()
    expect(await readFile(destination)).toEqual(bytes)
  } finally { release() }
  await publish()
  expect(await readdir(cache.directory)).toEqual([input.book.id + '.sqlite'])
})

it.each([true, false])('重启依据已提交代次决定保留新索引或恢复旧索引（已提交 %s），恢复可重入', async committed => {
  const { input, cache, destination, publish } = await fixture()
  await publish()
  const before = await cache.inspectPublished(input.book.id)
  const marker = destination + '.encoding', backup = destination + '.previous', next = destination + '.saved'
  let intent: Buffer
  // Keep the actual intent and old inode to reproduce an interrupted process after publication.
  await expect(withEncodingIndex(root, worker, { ...input, generation: randomUUID() }, swap => {
    swap()
    intent = readFileSync(marker)
    renameSync(destination, next)
    throw new Error('interrupt')
  })).rejects.toThrow('interrupt')
  expect((await cache.inspectPublished(input.book.id))?.identity.ino).toBe(before?.identity.ino)
  const candidate = lstatSync(next, { bigint: true }).ino
  await rename(destination, backup)
  await writeFile(marker, intent!)
  await rename(next, destination)
  await recoverEncodingIndex(root, input.book.id, committed)
  await recoverEncodingIndex(root, input.book.id, committed)
  expect((await cache.inspectPublished(input.book.id))?.identity.ino).toBe(committed ? candidate : before?.identity.ino)
  expect(await readdir(cache.directory)).toEqual([input.book.id + '.sqlite'])
})
