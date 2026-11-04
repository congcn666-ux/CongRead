// @vitest-environment node
import { randomUUID } from 'node:crypto'
import * as files from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { build } from 'vite'
import { afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { DatabaseConnection } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { BookImportService } from '../../src/main/services/book-import-service'
import { analyzeTxtChapters } from '../../src/main/services/chapters/outline'
import { createChapterSearchSourceReader } from '../../src/main/services/search/chapter-source-reader'
import { createIndexProcessor } from '../../src/main/services/search/index-processor'
import { runSearchQueryWorker } from '../../src/main/services/search/query-worker-client'
import { SearchService } from '../../src/main/services/search/service'
import type { SearchServiceOptions } from '../../src/main/services/search/service'

const directory = path.resolve('.vite/test-chapter-query-service')
const indexWorker = path.join(directory, 'index.cjs'), queryWorker = path.join(directory, 'query.cjs')
beforeAll(async () => {
  for (const [entry, filename, emptyOutDir] of [['worker-entry', 'index.cjs', true], ['query-worker-entry', 'query.cjs', false]] as const) {
    await build({ configFile: false, logLevel: 'silent', build: { ssr: path.resolve(`src/main/services/search/${entry}.ts`),
      outDir: directory, emptyOutDir, rollupOptions: { output: { format: 'cjs', entryFileNames: filename } } } })
  }
}, 30_000)
let root: string, userData: string, connection: DatabaseConnection
const services: SearchService[] = []
beforeEach(async () => {
  root = await files.mkdtemp(path.join(tmpdir(), 'congread-chapter-query-service-'))
  userData = path.join(root, 'data'); await files.mkdir(userData)
  connection = new DatabaseConnection(path.join(userData, 'facts.sqlite'), 1000, 'DELETE').open()
})
afterEach(async () => {
  for (const service of services.splice(0)) service.dispose()
  connection.close(); await files.rm(root, { recursive: true, force: true })
})
async function fixture(analysed = true) {
  const context = createSqliteRepositoryContext(connection)
  const text = Array.from({ length: 17 }, (_, index) => `第${index + 1}章 共同标题\n\n共同正文\n\n`).join('')
  const filename = path.join(root, '原文.txt'); await files.writeFile(filename, text)
  const book = await new BookImportService(userData, context.library).import(filename)
  const analyse = () => context.chapters.replace({ bookId: book.id, contentHash: book.contentHash,
    expectedGeneration: context.chapters.getSnapshot(book.id).analysis?.generation ?? null,
    generation: randomUUID(), outline: analyzeTxtChapters(text) })
  if (analysed) analyse()
  const chapters = createChapterSearchSourceReader(context.chapters)
  const publish = () => createIndexProcessor(userData, context.library, indexWorker, { force: true, chapters })(
    { bookId: book.id, contentHash: book.contentHash }, { signal: new AbortController().signal, reportProgress: () => true,
      enterCommit: () => true, enterFinalize: () => true })
  await publish()
  const service = (options: SearchServiceOptions = {}) => {
    const value = new SearchService(userData, context.library, queryWorker, undefined, { chapters, ...options })
    services.push(value); return value
  }
  const query = (extra: object = {}) => ({ schemaVersion: 1 as const, scope: { kind: 'book' as const, bookId: book.id },
    keyword: '共同标题', pageSize: 1, filters: { fields: ['chapter'] }, ...extra })
  const hide = () => connection.database.prepare('UPDATE chapters SET hidden=1 WHERE book_id=? AND sort_order=0').run(book.id)
  return { context, book, chapters, publish, service, query, hide, analyse }
}

it('真实查询按当前章节修订返回准确起点，隐藏后旧结果和旧游标立即失效', async () => {
  const f = await fixture(), search = f.service()
  const first = await search.query(f.query())
  expect(first.state).toBe('ready'); expect(first.total).toBe(17)
  expect(first.nextCursor).not.toBeNull()
  const sources = f.chapters(f.book.id).documents
  expect(first.items[0].locator).toEqual(sources.find(({ source }) => source.id === first.items[0].sourceId)!.source.locator)
  f.hide()
  expect(await search.getStatus(f.book.id)).toMatchObject({ state: 'stale', staleReason: 'facts-changed' })
  expect(await search.query(f.query())).toMatchObject({ state: 'unavailable', total: null, items: [] })
  await expect(search.query(f.query({ cursor: first.nextCursor }))).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
  await f.publish()
  expect((await search.query(f.query())).total).toBe(16)
  await expect(search.query(f.query({ cursor: first.nextCursor }))).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
})

it('未分析时正文与书名索引可用且没有伪造章节，完成分析后当前修订改变', async () => {
  const f = await fixture(false), search = f.service()
  expect(await search.getStatus(f.book.id)).toMatchObject({ state: 'ready' })
  expect(await search.query(f.query())).toMatchObject({ state: 'ready', total: 0 })
  expect(await search.query(f.query({ keyword: '共同正文', filters: { fields: ['body'] } })))
    .toMatchObject({ state: 'ready', total: 17 })
  f.analyse()
  expect(await search.getStatus(f.book.id)).toMatchObject({ state: 'stale', staleReason: 'facts-changed' })
  await f.publish()
  expect((await search.query(f.query())).total).toBe(17)
})

it('查询线程返回期间目录发生变化时拒绝迟到结果', async () => {
  const f = await fixture(), search = f.service({ queryRunner: async (...args) => {
    const result = await runSearchQueryWorker(...args)
    f.hide()
    return result
  } })
  await expect(search.query(f.query())).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
})
