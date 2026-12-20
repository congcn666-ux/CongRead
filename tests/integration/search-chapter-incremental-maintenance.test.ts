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
import { SearchCacheFiles } from '../../src/main/services/search/cache-files'
import { captureChapterSearchSources } from '../../src/main/services/search/chapter-sources'
import { createChapterSearchSourceReader } from '../../src/main/services/search/chapter-source-reader'
import { createTxtLocator } from '../../src/shared/locator'
import { createIndexProcessor } from '../../src/main/services/search/index-processor'
import { createIncrementalIndexProcessor, withSqliteChapterIncrementalSources,
  type IncrementalIndexSource } from '../../src/main/services/search/incremental-processor'
import { SearchMaintenance } from '../../src/main/services/search/maintenance'
import { SearchRepository } from '../../src/main/services/search/repository'
import { runIndexWorker } from '../../src/main/services/search/worker-client'
import { TaskCoordinator, type TaskExecutionContext } from '../../src/main/services/tasks/coordinator'
import { verifyPublishedSearchCache } from '../../src/main/services/search/verify-cache'
import type { SearchFieldUpdate } from '../../src/main/services/search/contracts'

const workerFile = path.resolve('.vite/test-chapter-incremental/index.cjs')
beforeAll(async () => {
  await build({ configFile: false, logLevel: 'silent', build: { ssr: path.resolve('src/main/services/search/worker-entry.ts'),
    outDir: path.dirname(workerFile), emptyOutDir: true, rollupOptions: { output: { format: 'cjs', entryFileNames: 'index.cjs' } } } })
}, 30_000)
let root: string, userData: string, connection: DatabaseConnection
beforeEach(async () => {
  root = await files.mkdtemp(path.join(tmpdir(), 'congread-chapter-incremental-'))
  userData = path.join(root, 'data'); await files.mkdir(userData)
  connection = new DatabaseConnection(path.join(userData, 'facts.sqlite'), 1000, 'DELETE').open()
})
afterEach(async () => { connection.close(); await files.rm(root, { recursive: true, force: true }) })
const immediate = (): TaskExecutionContext => ({ signal: new AbortController().signal, reportProgress: () => true,
  enterCommit: () => true, enterFinalize: () => true })

async function fixture() {
  const context = createSqliteRepositoryContext(connection)
  const text = '第一章 星河\n\n正文一\n\n第二章 远方\n\n正文二\n'
  const sourceFile = path.join(root, '原书.txt'); await files.writeFile(sourceFile, text)
  const book = await new BookImportService(userData, context.library).import(sourceFile)
  context.chapters.replace({ bookId: book.id, contentHash: book.contentHash, expectedGeneration: null,
    generation: randomUUID(), outline: analyzeTxtChapters(text) })
  const chapters = () => captureChapterSearchSources(context.chapters, book.id)
  const cache = await SearchCacheFiles.open(userData)
  await createIndexProcessor(userData, context.library, workerFile, { chapters })(
    { bookId: book.id, contentHash: book.contentHash }, immediate())
  const current = () => context.library.getIndexFactSnapshot(book.id)
  const base: IncrementalIndexSource = {
    async capture(update) {
      const facts = current()
      return { facts: { bookId: book.id, contentHash: facts.contentHash, contentLength: facts.contentLength,
        format: 'txt', revision: facts.revision },
      documents: update.fields.map((field) => ({ field, source: { id: `${book.id}:${field}`, bookId: book.id,
        text: field === 'title' ? facts.title : '', locator: { schemaVersion: 1, format: 'txt', offset: 0 } } })) }
    },
    isCurrent(stamp) { return current().revision === stamp.revision },
  }
  const adapted = withSqliteChapterIncrementalSources(base, context.library, (id) => captureChapterSearchSources(context.chapters, id))
  const published = async () => (await cache.inspectPublished(book.id))!
  const generation = () => {
    const reader = new DatabaseConnection(path.join(cache.directory, `${book.id}.sqlite`), 1000, 'DELETE').open()
    try { return new SearchRepository(reader, { readOnly: true }).getGeneration() } finally { reader.close() }
  }
  const request = (fields: SearchFieldUpdate['fields']): SearchFieldUpdate => ({ bookId: book.id,
    contentHash: book.contentHash, expectedContentHash: book.contentHash, expectedGeneration: generation(), fields })
  const rows = () => {
    const reader = new DatabaseConnection(path.join(cache.directory, `${book.id}.sqlite`), 1000, 'DELETE').open()
    try { return reader.database.prepare('SELECT field,source_id,body,locator_json FROM search_chunks ORDER BY field,source_id').all() }
    finally { reader.close() }
  }
  return { context, book, text, chapters, cache, adapted, current, request, rows, published }
}

it('编辑与恢复书名走增量发布，保留正文和目录', async () => {
  const f = await fixture(), tasks = new TaskCoordinator()
  const before = f.rows().filter(row => row.field !== 'title')
  const maintenance = new SearchMaintenance(userData, f.context.library, workerFile, tasks,
    { chapters: f.chapters, rebuild: async () => { throw new Error('不应全量重建') } })
  try {
    for (const metadata of [{ title: '溪谷新书名', author: '作者', description: null }, null]) {
      f.context.books.setMetadata(f.book.id, metadata)
      expect(await maintenance.startAll('check').done).toMatchObject({ succeeded: 1 })
      expect(f.rows().filter(row => row.field === 'title').map(row => row.body)).toEqual([metadata?.title ?? f.book.title])
      expect(f.rows().filter(row => row.field !== 'title')).toEqual(before)
    }
  } finally { maintenance.dispose(); await tasks.beginShutdown() }
})

it('标签增量替换保留正文、书名和章节，改名后只留下新词，删除后清空', async () => {
  const f = await fixture()
  const bookId = f.book.id
  const chapters = createChapterSearchSourceReader(f.context.chapters, id => f.context.annotations.searchMarks(id),
    id => f.context.tags.searchTags(id))
  const before = f.rows()
  const tasks = new TaskCoordinator()
  const maintenance = new SearchMaintenance(userData, f.context.library, workerFile, tasks,
    { chapters, rebuild: async () => { throw new Error('不应全量重建') } })
  async function check(names: string[]) {
    expect(await maintenance.startAll('check').done).toMatchObject({ succeeded: 1 })
    const rows = f.rows()
    expect(rows.filter(row => row.field !== 'tag')).toEqual(before)
    expect(rows.filter(row => row.field === 'tag').map(row => row.body).sort()).toEqual(names.sort())
  }
  try {
    const a = f.context.tags.create('旅行日记')
    const b = f.context.tags.create('中文读物')
    f.context.libraryOrganization.organize({ bookId, status: 'finished', tagIds: [a.id, b.id] })
    await check([a.name, b.name])
    f.context.tags.rename(a.id, '远方来信')
    await check(['远方来信', b.name])
    f.context.tags.delete(b.id)
    await check(['远方来信'])
    f.context.tags.setForBook(bookId, [])
    await check([])
  } finally { maintenance.dispose(); await tasks.beginShutdown() }
}, 30_000)

it('批注维护不重建正文，Worker 失败保留事实，重试恢复摘录和笔记，删除后无旧命中', async () => {
  const f = await fixture()
  const bookId = f.book.id
  const chapters = createChapterSearchSourceReader(f.context.chapters, id => f.context.annotations.searchMarks(id))
  const initial = chapters(bookId)
  const before = f.rows()
  const start = f.text.indexOf('正文一')
  const mark = await f.context.annotations.create(userData, {
    bookId, contentHash: f.book.contentHash, kind: 'note', quote: '正文一', note: '私有笔记',
    start: createTxtLocator(start, f.text.length), end: createTxtLocator(start + 3, f.text.length),
  }, () => {})
  expect(chapters(bookId).revision).not.toBe(initial.revision)
  async function check(worker: string) {
    const tasks = new TaskCoordinator()
    const maintenance = new SearchMaintenance(userData, f.context.library, worker, tasks,
      { chapters, rebuild: async () => { throw new Error('不应全量重建') } })
    try { return await maintenance.startAll('check').done }
    finally { maintenance.dispose(); await tasks.beginShutdown() }
  }
  expect(await check(path.join(root, 'missing-worker.cjs'))).toMatchObject({ failed: 1 })
  expect(f.rows()).toEqual(before)
  expect((await f.context.annotations.listMarks({ bookId, cursor: null, pageSize: 10 })).items).toEqual([mark])
  expect(await check(workerFile)).toMatchObject({ succeeded: 1 })
  const notes = () => f.rows().filter(row => row.field === 'note').map(row => row.body).sort()
  expect(notes()).toEqual(['正文一', '私有笔记'].sort())
  expect(f.rows().filter(row => row.field !== 'note')).toEqual(before)
  const updated = f.context.annotations.update({ bookId, annotationId: mark.id, expectedUpdatedAt: mark.updatedAt,
    kind: 'note', note: '修改后' })
  expect(await check(workerFile)).toMatchObject({ succeeded: 1 })
  expect(notes()).toEqual(['修改后', '正文一'].sort())
  expect(f.context.annotations.deleteMark({ bookId, annotationId: mark.id, expectedUpdatedAt: updated.updatedAt })).toBe(true)
  expect(await check(workerFile)).toMatchObject({ succeeded: 1 })
  expect(f.rows()).toEqual(before)
  expect(chapters(bookId).revision).toBe(initial.revision)
}, 30_000)

it('SQLite 章节增量替换隐藏来源，修订和文档一起发布，正文与书名保持原样', async () => {
  const f = await fixture(), before = f.rows(), initial = f.chapters()
  expect(initial.documents).toHaveLength(2)
  connection.database.prepare('UPDATE chapters SET hidden=1 WHERE book_id=? AND sort_order=0').run(f.book.id)
  await createIncrementalIndexProcessor(userData, workerFile, f.adapted)(f.request(['chapter']), immediate())
  const after = f.rows(), visible = f.chapters()
  expect(after.filter((row) => row.field === 'chapter')).toHaveLength(1)
  expect(after.filter((row) => row.field !== 'chapter')).toEqual(before.filter((row) => row.field !== 'chapter'))
  expect(await verifyPublishedSearchCache(userData, workerFile, f.current(), new AbortController().signal,
    () => undefined, visible)).not.toBeNull()
  expect(await files.readFile(path.join(root, '原书.txt'), 'utf8')).toBe(f.text)
})

it('章目录变更后标题单字段增量深校验会保留旧缓存；章节同步后可再更新书名', async () => {
  const f = await fixture(), previous = await f.published(), before = await files.readFile(previous.filename)
  connection.database.prepare('UPDATE chapters SET hidden=1 WHERE book_id=? AND sort_order=0').run(f.book.id)
  connection.database.prepare('UPDATE books SET title=? WHERE id=?').run('更新书名', f.book.id)
  await expect(createIncrementalIndexProcessor(userData, workerFile, f.adapted)(f.request(['title']), immediate()))
    .rejects.toMatchObject({ code: 'STORAGE_FAILED' })
  expect(await files.readFile(previous.filename)).toEqual(before)
  await createIncrementalIndexProcessor(userData, workerFile, f.adapted)(f.request(['chapter', 'title']), immediate())
  const rows = f.rows()
  expect(rows.filter((row) => row.field === 'chapter')).toHaveLength(1)
  expect(rows.find((row) => row.field === 'title')?.body).toBe('更新书名')
  expect(await verifyPublishedSearchCache(userData, workerFile, f.current(), new AbortController().signal,
    () => undefined, f.chapters())).not.toBeNull()
})

it('已分析的空目录通过章节增量清空旧来源并保存新修订', async () => {
  const f = await fixture(), prior = f.chapters()
  f.context.chapters.replace({ bookId: f.book.id, contentHash: f.book.contentHash,
    expectedGeneration: prior.generation, generation: randomUUID(),
    outline: { ...analyzeTxtChapters(f.text), chapters: [] } })
  const empty = f.chapters()
  expect(empty).toMatchObject({ state: 'ready', documents: [] })
  await createIncrementalIndexProcessor(userData, workerFile, f.adapted)(f.request(['chapter']), immediate())
  expect(f.rows().filter((row) => row.field === 'chapter')).toEqual([])
  expect(await verifyPublishedSearchCache(userData, workerFile, f.current(), new AbortController().signal,
    () => undefined, empty)).not.toBeNull()
})

it('增量 Worker 输出自洽但章节标题被篡改时，深校验拒绝并保留原缓存', async () => {
  const f = await fixture(), previous = await f.published(), before = await files.readFile(previous.filename)
  connection.database.prepare('UPDATE chapters SET title=? WHERE book_id=? AND sort_order=0').run('第一章 改名', f.book.id)
  let committed = false
  await expect(createIncrementalIndexProcessor(userData, workerFile, f.adapted, {
    runWorker: async (...args) => {
      await runIndexWorker(...args)
      if (args[1].mode !== 'integrity') {
        const working = new DatabaseConnection(args[1].filename, 1000, 'DELETE').open()
        try { working.database.exec("UPDATE search_chunks SET body='伪造章节' WHERE field='chapter' AND chunk_index=0; INSERT INTO search_fts(search_fts) VALUES('rebuild')") }
        finally { working.close() }
      }
    },
  })(f.request(['chapter']), { ...immediate(), enterCommit: () => { committed = true; return true } }))
    .rejects.toMatchObject({ code: 'STORAGE_FAILED' })
  expect(committed).toBe(false)
  expect(await files.readFile(previous.filename)).toEqual(before)
})

it.each(['worker', 'commit', 'finalize'] as const)('章节在 %s 阶段变化时拒绝确认', async (phase) => {
  const f = await fixture(), initialRevision = f.chapters().revision
  const previous = await f.published(), before = await files.readFile(previous.filename)
  const mutate = () => connection.database.prepare('UPDATE chapters SET hidden=1-hidden WHERE book_id=? AND sort_order=0').run(f.book.id)
  const processor = createIncrementalIndexProcessor(userData, workerFile, f.adapted, phase === 'worker'
    ? { runWorker: async (...args) => { await runIndexWorker(...args); if (args[1].mode !== 'integrity') mutate() } } : {})
  await expect(processor(f.request(['chapter']), { ...immediate(),
    enterCommit: () => { if (phase === 'commit') mutate(); return true },
    enterFinalize: () => { if (phase === 'finalize') mutate(); return true },
  })).rejects.toMatchObject({ code: 'CANCELLED' })
  if (phase !== 'finalize') expect(await files.readFile(previous.filename)).toEqual(before)
  expect(f.chapters().revision).not.toBe(initialRevision)
})

it('维护检查仅刷新章节字段，保留正文/书名行和旧缓存字节', async () => {
  const f = await fixture(), previous = await f.published(), before = await files.readFile(previous.filename)
  const rows = f.rows(), progress: number[] = []
  connection.database.prepare('UPDATE chapters SET hidden=1 WHERE book_id=? AND sort_order=0').run(f.book.id)
  const tasks = new TaskCoordinator(), maintenance = new SearchMaintenance(userData, f.context.library, workerFile,
    tasks, { chapters: f.chapters, rebuild: async () => { throw new Error('unexpected full rebuild') } })
  try {
    tasks.subscribe((snapshots) => { if (snapshots[0]) progress.push(snapshots[0].completedUnits) })
    expect(await maintenance.startAll('check').done).toMatchObject({ state: 'completed', succeeded: 1, failed: 0 })
    expect(f.rows().filter((row) => row.field !== 'chapter')).toEqual(rows.filter((row) => row.field !== 'chapter'))
    expect(f.rows().filter((row) => row.field === 'chapter')).toHaveLength(1)
    expect(progress).toEqual([...progress].sort((a, b) => a - b))
    expect(await verifyPublishedSearchCache(userData, workerFile, f.current(), new AbortController().signal,
      () => undefined, f.chapters())).not.toBeNull()
    const retained = (await files.readdir(f.cache.directory)).filter((name) => name.endsWith('.retained'))
    expect(retained).toHaveLength(1)
    expect(await files.readFile(path.join(f.cache.directory, retained[0]!, 'index.sqlite'))).toEqual(before)
  } finally { maintenance.dispose(); await tasks.beginShutdown() }
})

it.each(['old-schema', 'stale-title'] as const)('维护增量遇到 %s 时在提交前修复，保留原缓存', async (mode) => {
  const f = await fixture(), previous = await f.published()
  if (mode === 'old-schema') {
    const writer = new DatabaseConnection(previous.filename, 1000, 'DELETE').open()
    try { writer.database.exec('ALTER TABLE search_books DROP COLUMN chapter_revision') } finally { writer.close() }
  } else {
    const writer = new DatabaseConnection(previous.filename, 1000, 'DELETE').open()
    try { writer.database.exec("UPDATE search_chunks SET body='旧标题损坏' WHERE field='title'; INSERT INTO search_fts(search_fts) VALUES('rebuild')") }
    finally { writer.close() }
  }
  const before = await files.readFile(previous.filename), progress: number[] = []
  connection.database.prepare('UPDATE chapters SET hidden=1 WHERE book_id=? AND sort_order=0').run(f.book.id)
  const tasks = new TaskCoordinator(), maintenance = new SearchMaintenance(userData, f.context.library, workerFile,
    tasks, { chapters: f.chapters })
  try {
    tasks.subscribe((snapshots) => { if (snapshots[0]) progress.push(snapshots[0].completedUnits) })
    expect(await maintenance.startAll('check').done).toMatchObject({ state: 'completed', succeeded: 1, failed: 0 })
    expect(progress).toEqual([...progress].sort((a, b) => a - b))
    expect(await verifyPublishedSearchCache(userData, workerFile, f.current(), new AbortController().signal,
      () => undefined, f.chapters())).not.toBeNull()
    const retained = (await files.readdir(f.cache.directory)).filter((name) => name.endsWith('.retained'))
    expect(retained).toHaveLength(1)
    expect(await files.readFile(path.join(f.cache.directory, retained[0]!, 'index.sqlite'))).toEqual(before)
  } finally { maintenance.dispose(); await tasks.beginShutdown() }
})

it.each(['change', 'shutdown'] as const)('维护增量进入提交后 %s 不会在同任务重启全量', async (mode) => {
  const f = await fixture(), previous = await f.published(), before = await files.readFile(previous.filename)
  connection.database.prepare('UPDATE chapters SET hidden=1 WHERE book_id=? AND sort_order=0').run(f.book.id)
  const tasks = new TaskCoordinator()
  let rebuilt = false
  const maintenance = new SearchMaintenance(userData, f.context.library, workerFile, tasks,
    { chapters: f.chapters, rebuild: async () => { rebuilt = true; throw new Error('unexpected rebuild') } })
  try {
    let triggered = false
    tasks.subscribe((snapshots) => {
      if (!triggered && snapshots[0]?.phase === 'committing') {
        triggered = true
        if (mode === 'change') connection.database.prepare('UPDATE chapters SET hidden=0 WHERE book_id=? AND sort_order=0').run(f.book.id)
        else { maintenance.dispose(); void tasks.beginShutdown() }
      }
    })
    const task = maintenance.enqueue(f.book.id, 'check')
    // subscribe immediately delivers the current snapshot, including fast completions.
    let unsubscribe: (() => void) | undefined
    try {
      await new Promise<void>((resolve) => {
        unsubscribe = tasks.subscribe((snapshots) => {
          if (snapshots.some(item => item.id === task.id && item.finishedAt !== null)) resolve()
        })
      })
    } finally { unsubscribe?.() }
    expect(triggered).toBe(true)
    expect(tasks.get(task.id)?.state).toBe(mode === 'change' ? 'failed' : 'succeeded')
    expect(rebuilt).toBe(false)
    if (mode === 'change') expect(await files.readFile(previous.filename)).toEqual(before)
  } finally { maintenance.dispose(); await tasks.beginShutdown() }
})
