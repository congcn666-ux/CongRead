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
import { withAnnotationSources } from '../../src/main/services/search/annotation-sources'
import { SearchCacheFiles } from '../../src/main/services/search/cache-files'
import { captureChapterSearchSources } from '../../src/main/services/search/chapter-sources'
import { createIndexProcessor } from '../../src/main/services/search/index-processor'
import { assertSearchCacheIntegrity } from '../../src/main/services/search/integrity'
import { createRebuildIndexProcessor } from '../../src/main/services/search/rebuild-processor'
import { SearchRepository } from '../../src/main/services/search/repository'
import { verifyPublishedSearchCache } from '../../src/main/services/search/verify-cache'
import { runIndexWorker } from '../../src/main/services/search/worker-client'
import type { TaskExecutionContext } from '../../src/main/services/tasks/coordinator'

const workerFile = path.resolve('.vite/test-chapter-index-sources/index.cjs')
beforeAll(async () => {
  await build({ configFile: false, logLevel: 'silent', build: { ssr: path.resolve('src/main/services/search/worker-entry.ts'),
    outDir: path.dirname(workerFile), emptyOutDir: true, rollupOptions: { output: { format: 'cjs', entryFileNames: 'index.cjs' } } } })
}, 30_000)
let root: string, userData: string, connection: DatabaseConnection
beforeEach(async () => {
  root = await files.mkdtemp(path.join(tmpdir(), 'congread-chapter-index-sources-'))
  userData = path.join(root, 'data'); await files.mkdir(userData)
  connection = new DatabaseConnection(path.join(userData, 'facts.sqlite'), 1000, 'DELETE').open()
})
afterEach(async () => { connection.close(); await files.rm(root, { recursive: true, force: true }) })
const immediate = (): TaskExecutionContext => ({ signal: new AbortController().signal, reportProgress: () => true,
  enterCommit: () => true, enterFinalize: () => true })
async function fixture() {
  const context = createSqliteRepositoryContext(connection)
  const text = Array.from({ length: 17 }, (_, index) => `第${index + 1}章 标题\n\n章节正文\n\n`).join('')
  const source = path.join(root, '原文.txt'); await files.writeFile(source, text)
  const book = await new BookImportService(userData, context.library).import(source)
  context.chapters.replace({ bookId: book.id, contentHash: book.contentHash, expectedGeneration: null,
    generation: randomUUID(), outline: analyzeTxtChapters(text) })
  const chapters = (id: string) => captureChapterSearchSources(context.chapters, id)
  const cache = await SearchCacheFiles.open(userData)
  return { context, book, chapters, cache, source, text }
}
function inspect(filename: string, book: { id: string; contentHash: string; title: string; contentLength: number },
  chapter: ReturnType<typeof captureChapterSearchSources>) {
  const reader = new DatabaseConnection(filename, 1000, 'DELETE').open()
  try {
    expect(new SearchRepository(reader).getStatus({ ...book, chapterRevision: chapter.revision }).state).toBe('ready')
    const rows = reader.database.prepare("SELECT source_id,body,locator_json FROM search_chunks WHERE field='chapter' ORDER BY source_id").all()
    expect(rows).toHaveLength(chapter.documents.length)
    assertSearchCacheIntegrity(reader, { ...book, chapterRevision: chapter.revision,
      chapters: chapter.documents.map(({ source }) => ({ id: source.id, title: source.text, offset: source.locator.offset })) })
    return rows
  } finally { reader.close() }
}

it('真实 SQLite 目录经初建和全量重建进入 Worker，隐藏后旧缓存保留并换代', async () => {
  const f = await fixture(), job = { bookId: f.book.id, contentHash: f.book.contentHash }
  await createIndexProcessor(userData, f.context.library, workerFile, { chapters: f.chapters })(job, immediate())
  const before = (await f.cache.inspectPublished(f.book.id))!, current = f.chapters(f.book.id)
  expect(current.documents).toHaveLength(17)
  expect(inspect(before.filename, f.book, current)).toHaveLength(17)
  connection.database.prepare('UPDATE chapters SET hidden=1 WHERE book_id=? AND sort_order=0').run(f.book.id)
  const hidden = f.chapters(f.book.id)
  expect(hidden.revision).not.toBe(current.revision)
  await createRebuildIndexProcessor(userData, f.context.library, workerFile, { chapters: f.chapters })(job, immediate())
  const after = (await f.cache.inspectPublished(f.book.id))!
  expect(after.identity.ino).not.toBe(before.identity.ino)
  expect(inspect(after.filename, f.book, hidden)).toHaveLength(16)
  expect((await files.readFile(f.source, 'utf8'))).toBe(f.text)
  expect((await new BookImportService(userData, f.context.library).read(f.book.id)).text).toBe(f.text)
})

it('初建和重建分别收录摘录与笔记，检查能区分未提供批注和明确清空', async () => {
  const f = await fixture(), job = { bookId: f.book.id, contentHash: f.book.contentHash }
  const mark = { id: randomUUID(), offset: 0, orphaned: false, quote: f.text.slice(0, 6), note: '🚀'.repeat(500) }
  const chapters = () => withAnnotationSources(f.chapters(f.book.id), [mark])
  const verify = (sources: ReturnType<typeof chapters>) =>
    verifyPublishedSearchCache(userData, workerFile, f.book, immediate().signal, undefined, sources)
  await createIndexProcessor(userData, f.context.library, workerFile, { chapters })(job, immediate())
  const initial = chapters()
  expect(initial.marks).toHaveLength(2)
  expect(await verify(initial)).not.toBeNull()
  expect(await verify({ ...initial, marks: undefined })).not.toBeNull()
  await expect(verify({ ...initial, marks: [] })).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
  mark.note = '新笔记'
  await createRebuildIndexProcessor(userData, f.context.library, workerFile, { chapters })(job, immediate())
  const updated = chapters()
  expect(await verify(updated)).not.toBeNull()
  await expect(verify({ ...updated, marks: initial.marks })).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
  const reader = new DatabaseConnection((await f.cache.inspectPublished(f.book.id))!.filename, 1000, 'DELETE').open()
  try {
    const rows = reader.database.prepare("SELECT source_id, body FROM search_chunks WHERE field='note' ORDER BY source_id").all()
    expect(rows).toEqual([{ source_id: initial.marks![1]!.source.id, body: mark.note },
      { source_id: initial.marks![0]!.source.id, body: mark.quote }])
  } finally { reader.close() }
})

it('目录在初建发布前变化，拒绝旧来源而不生成可见缓存', async () => {
  const f = await fixture(), job = { bookId: f.book.id, contentHash: f.book.contentHash }
  let calls = 0
  const changing = (id: string) => {
    if (++calls === 2) connection.database.prepare('UPDATE chapters SET hidden=1 WHERE book_id=? AND sort_order=0').run(id)
    return f.chapters(id)
  }
  await expect(createIndexProcessor(userData, f.context.library, workerFile, { chapters: changing })(job, immediate()))
    .rejects.toMatchObject({ code: 'CANCELLED' })
  expect(await f.cache.inspectPublished(f.book.id)).toBeNull()
  expect(f.chapters(f.book.id).documents).toHaveLength(16)
  expect((await new BookImportService(userData, f.context.library).read(f.book.id)).text).toBe(f.text)
})

it.each(['initial', 'rebuild'] as const)('%s 提交状态通知修改章节后拒绝发布，保留原缓存', async (mode) => {
  const f = await fixture(), job = { bookId: f.book.id, contentHash: f.book.contentHash }
  await createIndexProcessor(userData, f.context.library, workerFile, { chapters: f.chapters })(job, immediate())
  const before = (await f.cache.inspectPublished(f.book.id))!, bytes = await files.readFile(before.filename)
  const context = { ...immediate(), enterCommit: () => {
    connection.database.prepare('UPDATE chapters SET hidden=1 WHERE book_id=? AND sort_order=0').run(f.book.id)
    return true
  } }
  const processor = mode === 'initial'
    ? createIndexProcessor(userData, f.context.library, workerFile, { force: true, chapters: f.chapters })
    : createRebuildIndexProcessor(userData, f.context.library, workerFile, { chapters: f.chapters })
  await expect(processor(job, context)).rejects.toMatchObject({ code: 'CANCELLED' })
  expect((await f.cache.inspectPublished(f.book.id))!.identity.ino).toBe(before.identity.ino)
  expect((await files.readFile(before.filename)).equals(bytes)).toBe(true)
})

it('初建提交通知修改书名后拒绝发布', async () => {
  const f = await fixture(), job = { bookId: f.book.id, contentHash: f.book.contentHash }
  await expect(createIndexProcessor(userData, f.context.library, workerFile, { chapters: f.chapters })(job,
    { ...immediate(), enterCommit: () => {
      connection.database.prepare('UPDATE books SET title=? WHERE id=?').run('新书名', f.book.id)
      return true
    } })).rejects.toMatchObject({ code: 'CANCELLED' })
  expect(await f.cache.inspectPublished(f.book.id)).toBeNull()
})

it('幂等快路径的完成通知修改章节后不确认成功', async () => {
  const f = await fixture(), job = { bookId: f.book.id, contentHash: f.book.contentHash }
  await createIndexProcessor(userData, f.context.library, workerFile, { chapters: f.chapters })(job, immediate())
  await expect(createIndexProcessor(userData, f.context.library, workerFile, { chapters: f.chapters })(job,
    { ...immediate(), enterFinalize: () => {
      connection.database.prepare('UPDATE chapters SET hidden=1 WHERE book_id=? AND sort_order=0').run(f.book.id)
      return true
    } })).rejects.toMatchObject({ code: 'CANCELLED' })
})

it('初建 Worker 输出修订正确但章节自洽损坏时，深校验拒绝发布', async () => {
  const f = await fixture(), job = { bookId: f.book.id, contentHash: f.book.contentHash }
  let committed = false
  await expect(createIndexProcessor(userData, f.context.library, workerFile, { chapters: f.chapters,
    runWorker: async (...args) => {
      await runIndexWorker(...args)
      if (args[1].mode !== 'integrity') {
        const cache = new DatabaseConnection(args[1].filename, 1000, 'DELETE').open()
        try { cache.database.exec("UPDATE search_chunks SET body='损坏标题' WHERE field='chapter'; INSERT INTO search_fts(search_fts) VALUES('rebuild')") }
        finally { cache.close() }
      }
    } })(job, { ...immediate(), enterCommit: () => { committed = true; return true } }))
    .rejects.toMatchObject({ code: 'STORAGE_FAILED' })
  expect(committed).toBe(false)
  expect(await f.cache.inspectPublished(f.book.id)).toBeNull()
})

it('初建期间另一任务先发布时拒绝迟到缓存', async () => {
  const f = await fixture(), job = { bookId: f.book.id, contentHash: f.book.contentHash }
  let publishedInode: bigint | undefined, committed = false
  await expect(createIndexProcessor(userData, f.context.library, workerFile, { chapters: f.chapters,
    runWorker: async (...args) => {
      await runIndexWorker(...args)
      if (args[1].mode !== 'integrity') {
        await createIndexProcessor(userData, f.context.library, workerFile, { chapters: f.chapters })(job, immediate())
        publishedInode = (await f.cache.inspectPublished(f.book.id))!.identity.ino
      }
    } })(job, { ...immediate(), enterCommit: () => { committed = true; return true } })).rejects.toThrow()
  expect(committed).toBe(false)
  expect(publishedInode).toBeDefined()
  expect((await f.cache.inspectPublished(f.book.id))!.identity.ino).toBe(publishedInode)
})
