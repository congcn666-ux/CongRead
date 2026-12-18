// @vitest-environment node
import { randomUUID } from 'node:crypto'
import * as files from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { build } from 'vite'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { DatabaseConnection } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { BookImportService } from '../../src/main/services/book-import-service'
import { PostImportQueue } from '../../src/main/services/import/post-processing-queue'
import { readPostImportWork } from '../../src/main/services/import/post-processing'
import { createChapterProcessor } from '../../src/main/services/chapters/processor'
import { analyzeTxtChapters } from '../../src/main/services/chapters/outline'
import { runChapterWorker } from '../../src/main/services/chapters/worker-client'
import { createChapterSearchSourceReader } from '../../src/main/services/search/chapter-source-reader'
import { createIndexProcessor } from '../../src/main/services/search/index-processor'
import { runIndexWorker } from '../../src/main/services/search/worker-client'
import { createSearchRuntime } from '../../src/main/services/search/runtime'
import { TaskCoordinator } from '../../src/main/services/tasks/coordinator'

const directory = path.resolve('.vite/test-chapter-search-runtime')
const indexWorker = path.join(directory, 'search-worker.js'), chapterWorker = path.join(directory, 'chapter-worker.js')
beforeAll(async () => {
  for (const [entry, filename, emptyOutDir] of [
    ['search/worker-entry', 'search-worker.js', true], ['search/query-worker-entry', 'query-worker.js', false],
    ['chapters/worker-entry', 'chapter-worker.js', false],
  ] as const) await build({ configFile: false, logLevel: 'silent', build: {
    ssr: path.resolve(`src/main/services/${entry}.ts`), outDir: directory, emptyOutDir,
    rollupOptions: { output: { format: 'cjs', entryFileNames: filename } },
  } })
}, 30_000)
let root: string, userData: string, connection: DatabaseConnection
const disposals: (() => Promise<void>)[] = [], releases: (() => void)[] = []
function gate() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done }); releases.push(resolve)
  return { promise, resolve }
}
beforeEach(async () => {
  root = await files.mkdtemp(path.join(tmpdir(), 'congread-chapter-search-runtime-'))
  userData = path.join(root, 'data'); await files.mkdir(userData)
  connection = new DatabaseConnection(path.join(userData, 'facts.sqlite'), 1000, 'DELETE').open()
})
afterEach(async () => {
  for (const release of releases.splice(0)) release()
  for (const dispose of disposals.splice(0)) await dispose()
  connection.close(); await files.rm(root, { recursive: true, force: true })
})
async function fixture() {
  const context = createSqliteRepositoryContext(connection), tasks = new TaskCoordinator({ capacity: 3 })
  const text = '第一章 晨光出发\n\n这是一段自建正文。\n\n第二章 晨光归来\n\n另一段自建正文。'
  const source = path.join(root, '测试书名.txt'); await files.writeFile(source, text)
  const book = await new BookImportService(userData, context.library).import(source)
  const queue = new PostImportQueue(userData, context.library, tasks), chapters = createChapterSearchSourceReader(context.chapters)
  const retry = vi.fn(async (id: string) => { await queue.dispatchIndex(await context.library.get(id)) })
  const runtime = createSearchRuntime(userData, context.library, directory, tasks, queue, { chapters, retryPendingIndex: retry })
  disposals.push(async () => { queue.dispose(); runtime.dispose(); await tasks.beginShutdown() })
  const job = { bookId: book.id, contentHash: book.contentHash }
  const query = (field: string, keyword: string) => runtime.service.query({ schemaVersion: 1, scope: { kind: 'book', bookId: book.id },
    keyword, pageSize: 20, filters: { fields: [field] } })
  const settled = () => vi.waitFor(async () => {
    expect(tasks.list().every((task) => task.finishedAt !== null)).toBe(true)
    expect(await runtime.service.getStatus(book.id)).toMatchObject({ state: 'ready' })
  }, { timeout: 15_000 })
  return { context, tasks, text, book, queue, chapters, retry, runtime, job, query, settled }
}

it.each(['index-first', 'analysis-first'] as const)('%s：真实SQLite/两个Worker/运行时补齐章节命中并确认导入持久待办', async (order) => {
  const f = await fixture(), release = gate(), indexCaptured = gate()
  let indexRuns = 0
  f.queue.register('index', createIndexProcessor(userData, f.context.library, indexWorker, {
    chapters: f.chapters, runWorker: async (...args) => {
      const result = await runIndexWorker(...args)
      indexRuns++; indexCaptured.resolve()
      if (order === 'analysis-first' && indexRuns === 1) await release.promise
      return result
    },
  }))
  f.queue.register('analyze', createChapterProcessor(userData, f.context.chapters, chapterWorker, {
    onCommitted: f.runtime.chaptersCommitted, runWorker: async (...args) => {
      await indexCaptured.promise
      if (order === 'index-first') await release.promise
      return runChapterWorker(...args)
    },
  }))
  await f.queue.dispatch(f.book)
  const initialIndex = f.queue.getTask(f.job, 'index')!.id
  if (order === 'index-first') await vi.waitFor(() => expect(f.tasks.get(initialIndex)?.state).toBe('succeeded'), { timeout: 15_000 })
  else await vi.waitFor(() => expect(f.context.chapters.getSnapshot(f.book.id).state).toBe('ready'), { timeout: 15_000 })
  f.runtime.start(); release.resolve()
  await vi.waitFor(async () => expect((await readPostImportWork(userData, f.book))?.pending).toEqual([]), { timeout: 15_000 })
  await f.settled()
  const page = await f.query('chapter', '晨光')
  expect(page).toMatchObject({ state: 'ready', total: 2 })
  for (const hit of page.items) expect(hit.locator).toEqual(f.chapters(f.book.id).documents.find(({ source }) => source.id === hit.sourceId)!.source.locator)
  expect(f.retry).toHaveBeenCalled()
  if (order === 'analysis-first') {
    expect(f.tasks.get(initialIndex)?.state).toBe('cancelled')
    expect(f.queue.getTask(f.job, 'index')).toMatchObject({ state: 'succeeded' })
    expect(f.queue.getTask(f.job, 'index')!.id).not.toBe(initialIndex)
  }
}, 30_000)

it('分析失败时真实运行时继续提供正文和书名搜索，未分析章节返回零命中', async () => {
  const f = await fixture()
  f.queue.register('index', createIndexProcessor(userData, f.context.library, indexWorker, { chapters: f.chapters }))
  f.queue.register('analyze', async () => { throw new Error('analysis unavailable') })
  await f.queue.dispatch(f.book); f.runtime.start(); await f.settled()
  expect((await readPostImportWork(userData, f.book))?.pending).toEqual(['analyze'])
  expect(await f.query('chapter', '晨光')).toMatchObject({ state: 'ready', total: 0 })
  expect((await f.query('body', '自建正文')).total).toBe(2)
  expect((await f.query('title', '测试书名')).total).toBe(1)
  expect(f.retry).toHaveBeenCalledOnce()
}, 30_000)

it('没有提交通知时，真实启动全扫仍把旧的无章节索引修复到当前事实', async () => {
  const f = await fixture()
  await createIndexProcessor(userData, f.context.library, indexWorker, { chapters: f.chapters })(f.job, {
    signal: new AbortController().signal, reportProgress: () => true, enterCommit: () => true, enterFinalize: () => true,
  })
  f.context.chapters.replace({ ...f.job, expectedGeneration: null, generation: randomUUID(), outline: analyzeTxtChapters(f.text) })
  expect(await f.runtime.service.getStatus(f.book.id)).toMatchObject({ state: 'stale' })
  f.runtime.start(); await f.settled()
  expect(await f.query('chapter', '晨光')).toMatchObject({ state: 'ready', total: 2 })
  expect(f.retry).toHaveBeenCalledOnce()
}, 30_000)
