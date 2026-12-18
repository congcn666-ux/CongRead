// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import iconv from 'iconv-lite'
import { build } from 'vite'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { readSearchBookmarks, readSearchMarks } from '../../src/main/db/annotations-repository'
import { DatabaseConnection } from '../../src/main/db/connection'
import { createSqliteRepositoryContext, type SqliteRepositoryContext } from '../../src/main/db/repositories'
import { BookImportService } from '../../src/main/services/book-import-service'
import { recoverEncodingSwitches, switchEncoding } from '../../src/main/services/encoding-switch'
import { POST_IMPORT_FILE } from '../../src/main/services/import/post-processing'
import { SearchCacheFiles } from '../../src/main/services/search/cache-files'
import { captureChapterSearchSources } from '../../src/main/services/search/chapter-sources'
import { assertSearchCacheIntegrity } from '../../src/main/services/search/integrity'
import { createTxtLocator } from '../../src/shared/locator'
import { calculatePercentage } from '../../src/shared/models'

const workers = path.resolve('.vite/encoding-switch-workers')
const text = '第一章 繁體中文\n\n閱讀測試\n\n第二章 閱讀測試\n\n繁體中文'
const raw = iconv.encode(text.replaceAll('\n', '\r\n'), 'big5')
let root: string, connection: DatabaseConnection
beforeAll(async () => {
  for (const [entry, name] of [['chapters/worker-entry.ts', 'chapter'], ['search/worker-entry.ts', 'search'],
    ['encoding-worker-entry.ts', 'encoding']]) {
    await build({ configFile: false, logLevel: 'silent', build: {
      ssr: path.resolve('src/main/services', entry), outDir: workers, emptyOutDir: false,
      rollupOptions: { output: { format: 'cjs', entryFileNames: name + '-worker.js' } },
    } })
  }
}, 30_000)
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'congread-switch-'))
  connection = new DatabaseConnection(path.join(root, 'facts.sqlite')).open()
})
afterEach(async () => { connection.close(); await rm(root, { recursive: true, force: true }) })

async function fixture() {
  const db = createSqliteRepositoryContext(connection)
  const books = new BookImportService(root, db.library)
  const source = path.join(root, '樣書.txt')
  await writeFile(source, raw)
  const book = await books.import(source)
  const directory = path.join(root, 'books', book.id)
  await rm(path.join(directory, POST_IMPORT_FILE))
  const run = async (encoding: 'big5' | 'gb18030') => {
    const result = await switchEncoding(root, db, workers, book.id, encoding, new AbortController().signal)
    if (result.state !== 'applied') throw new Error('无定位的图书不应要求迁移确认')
    return result.book
  }
  return { db, books, book, directory, source, run }
}

it('使用真实工作线程切换正文、目录和搜索，SQL 延迟约束在提交失败时恢复三者', async () => {
  const { db, books, book, directory, source, run } = await fixture()
  const next = await run('big5')
  expect(next.sourceEncoding).toBe('big5')
  expect(next.contentHash).not.toBe(book.contentHash)
  expect(await books.read(book.id)).toEqual({ book: next, text })
  const chapters = captureChapterSearchSources(db.chapters, book.id)
  expect(chapters.documents.map(d => d.source.text)).toEqual(['第一章 繁體中文', '第二章 閱讀測試'])
  const cache = await SearchCacheFiles.open(root)
  async function verifyIndex() {
    const published = await cache.inspectPublished(book.id)
    const reader = new DatabaseConnection(published!.filename, 1000, 'DELETE').open()
    try {
      assertSearchCacheIntegrity(reader, { ...next, chapterRevision: chapters.revision,
        chapters: chapters.documents.map(({ source }) => ({ id: source.id, title: source.text, offset: source.locator.offset })) })
    } finally { reader.close() }
  }
  await verifyIndex()
  connection.database.exec(`CREATE TRIGGER fail_commit AFTER UPDATE OF source_encoding ON books
    BEGIN UPDATE books SET cover_asset_id = 'absent' WHERE id = NEW.id; END`)
  await expect(run('gb18030')).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
  expect(await books.read(book.id)).toEqual({ book: next, text })
  expect(captureChapterSearchSources(db.chapters, book.id)).toEqual(chapters)
  await verifyIndex()
  expect(await readFile(source)).toEqual(raw)
  expect(await readFile(path.join(directory, 'source.bin'))).toEqual(raw)
  expect((await readdir(root)).filter(n => n.startsWith('.encoding-'))).toEqual([])
  connection.database.exec('DROP TRIGGER fail_commit')
  expect(await run('gb18030')).toEqual(book)
  expect((await books.read(book.id)).text).toBe(iconv.decode(raw, 'gb18030').replaceAll('\r\n', '\n'))
}, 30_000)

it('重启按数据库代次恢复中断的正文发布，重复执行无副作用', async () => {
  const { db, book, directory, books } = await fixture()
  const original = await books.read(book.id)
  const canonical = path.join(directory, 'content.txt')
  const backup = path.join(root, `.encoding-${book.id}-${randomUUID()}.bak`)
  await mkdir(backup)
  await copyFile(canonical, path.join(backup, 'previous.txt'))
  await writeFile(canonical, text)
  db.close()
  connection.open()
  const reopened = createSqliteRepositoryContext(connection)
  await recoverEncodingSwitches(root, reopened)
  await recoverEncodingSwitches(root, reopened)
  expect(await new BookImportService(root, reopened.library).read(book.id)).toEqual(original)
  expect(await readdir(root)).not.toContain(path.basename(backup))
})

it('读取跨越切换时不返回旧元数据配新正文', async () => {
  const { db, books, book } = await fixture()
  vi.spyOn(db.library, 'get').mockResolvedValueOnce(book).mockResolvedValueOnce({ ...book, sourceEncoding: 'big5' })
  await expect(books.read(book.id)).rejects.toMatchObject({ code: 'CANCELLED' })
})

it('开头能预览但后续字节无法解码时，拒绝整本切换并清理临时正文', async () => {
  const before = 'a'.repeat(70_000) + '第二章 中文'
  const { books, id, run } = await locatedBook(before)
  expect(await books.previewEncoding(id, 'gb18030')).toMatchObject({ state: 'available', truncated: true })
  await expect(run()).rejects.toMatchObject({ code: 'DECODE_FAILED' })
  const directory = path.join(root, 'books', id)
  expect((await books.read(id)).text).toBe(before)
  expect(await readFile(path.join(directory, 'source.bin'))).toEqual(Buffer.from(before))
  expect((await readdir(directory)).sort()).toEqual(['content.txt', 'source.bin'])
})

async function locatedBook(before: string) {
  const db = createSqliteRepositoryContext(connection)
  const books = new BookImportService(root, db.library)
  const source = path.join(root, 'mixed.txt')
  await writeFile(source, before)
  const { id } = await books.import(source)
  await rm(path.join(root, 'books', id, POST_IMPORT_FILE))
  const locator = (offset: number) => JSON.stringify(createTxtLocator(offset, before.length))
  function mark(key: string, start: number, kind = 'bookmark', end?: number) {
    const now = new Date().toISOString()
    connection.database.prepare(`INSERT INTO annotations(id,book_id,kind,locator_schema_version,locator_format,
      start_locator_json,end_locator_json,quote,note,created_at,updated_at) VALUES(?,?,?,1,'txt',?,?,?,?,?,?)`)
      .run(key, id, kind, locator(start), end === undefined ? null : locator(end), before.slice(start, end),
        kind === 'note' ? '我的笔记' : null, now, now)
  }
  const rows = () => connection.database.prepare(`SELECT id, orphaned, quote, note,
    json_extract(start_locator_json, '$.offset') AS start, json_extract(end_locator_json, '$.offset') AS end
    FROM annotations WHERE book_id = ? ORDER BY id`).all(id)
  const run = (revision?: string) => switchEncoding(root, db, workers, id, 'gb18030', new AbortController().signal, revision)
  return { db, books, id, mark, rows, run }
}

async function indexedMarks(db: SqliteRepositoryContext, id: string) {
  const sources = captureChapterSearchSources(
    db.chapters, id,
    key => readSearchMarks(connection.database, key),
    key => db.tags.searchTags(key),
    key => readSearchBookmarks(connection.database, key),
    key => db.books.readAuthor(key),
  )
  const published = await (await SearchCacheFiles.open(root)).inspectPublished(id)
  expect(published).not.toBeNull()
  const reader = new DatabaseConnection(published!.filename, 1000, 'DELETE').open()
  try {
    expect(reader.database.prepare('SELECT chapter_revision FROM search_books WHERE book_id = ?').get(id))
      .toEqual({ chapter_revision: sources.revision })
    expect(reader.database.prepare("SELECT body FROM search_chunks WHERE book_id = ? AND field = 'tag' ORDER BY source_id").all(id))
      .toEqual(db.tags.searchTags(id).map(tag => ({ body: tag.name })))
    return reader.database.prepare(`SELECT body, source_id AS sourceId, json_extract(locator_json, '$.offset') AS offset
      FROM search_chunks WHERE book_id = ? AND field = 'note'`).all(id)
  } finally { reader.close() }
}

it('变长编码迁移进度、相邻书签、范围及笔记，提交故障后保留原定位', async () => {
  const before = '你好\n0123456789abcdef unique reading position 1234567890abcdef\n世界'
  const { db, id, mark, rows, run } = await locatedBook(before)
  const start = before.indexOf('unique')
  await db.library.updateProgress(id, start)
  mark('a', start)
  mark('b', start + 1)
  db.tags.setForBook(id, [db.tags.create('跨编码标签').id])
  mark('c', start, 'note', start + 6)
  mark('d', start, 'highlight', start + 6)
  mark('e', start, 'underline', start + 6)
  const original = rows()
  connection.database.exec(`CREATE TRIGGER reject_commit AFTER UPDATE OF source_encoding ON books
    BEGIN UPDATE books SET cover_asset_id = 'absent' WHERE id = NEW.id; END`)
  await expect(run()).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
  expect(rows()).toEqual(original)
  expect((await db.library.get(id)).progress.anchorOffset).toBe(start)
  connection.database.exec('DROP TRIGGER reject_commit')
  const result = await run()
  expect(result).toMatchObject({ state: 'applied', impact: { found: 6, missing: 0, ambiguous: 0, progress: 'relocated' },
    book: { progress: { anchorOffset: start + 1, percentage: calculatePercentage(start + 1, before.length + 2) } } })
  const after = iconv.decode(Buffer.from(before), 'gb18030')
  expect(rows()).toEqual([
    { id: 'a', orphaned: 0, start: start + 1, end: null, quote: after.slice(start + 1), note: null },
    { id: 'b', orphaned: 0, start: start + 2, end: null, quote: after.slice(start + 2), note: null },
    ...['c', 'd', 'e'].map(key => ({ id: key, orphaned: 0, start: start + 1, end: start + 7,
      quote: 'unique', note: key === 'c' ? '我的笔记' : null })),
  ])
  const notes = await indexedMarks(db, id)
  expect(notes).toContainEqual({ body: '我的笔记', sourceId: expect.stringMatching(/^mark:note:/), offset: start + 1 })
  expect(notes).toContainEqual({ body: 'unique', sourceId: expect.stringMatching(/^mark:quote:/), offset: start + 1 })
  expect(notes.every(row => row.offset === start + 1)).toBe(true)
})

it('原文缺失或重复时先停止，旧确认不能覆盖新批注，明确确认后保留孤立记录', async () => {
  const segment = '1234567890abcdef repeat passage abcdef1234567890\n'
  const before = '!你好\n' + segment.repeat(2) + '世界'
  const { db, books, id, mark, rows, run } = await locatedBook(before)
  await db.library.updateProgress(id, 2)
  mark('a', before.indexOf('repeat'))
  const first = await run()
  if (first.state !== 'confirmation') throw new Error('需要确认')
  expect(first.impact).toMatchObject({ missing: 1, ambiguous: 1, progress: 'reset' })
  expect((await books.read(id)).text).toBe(before)
  mark('b', 1, 'note', 3)
  const second = await run(first.revision)
  if (second.state !== 'confirmation') throw new Error('需要重新确认')
  expect(second.revision).not.toBe(first.revision)
  expect(second.impact.missing).toBe(2)
  expect(rows().every(row => row.orphaned === 0)).toBe(true)
  expect(await run(second.revision)).toMatchObject({ state: 'applied', book: { progress: { anchorOffset: 0 } } })
  expect(rows()).toMatchObject([{ id: 'a', orphaned: 1 }, { id: 'b', orphaned: 1, start: 1, end: 3, note: '我的笔记', quote: '你好' }])
  const notes = await indexedMarks(db, id)
  expect(notes).toContainEqual({ body: '我的笔记', sourceId: expect.stringMatching(/^orphan:note:/), offset: 0 })
  expect(notes).toContainEqual({ body: '你好', sourceId: expect.stringMatching(/^orphan:quote:/), offset: 0 })
})

it('暂存索引生成后修改笔记时拒绝发布，重试包含已保存的笔记', async () => {
  const before = '你好\n0123456789abcdef unique reading position 1234567890abcdef\n世界'
  const { db, books, id, mark, rows, run } = await locatedBook(before)
  const start = before.indexOf('unique')
  mark('n', start, 'note', start + 6)
  const commit = db.encoding.commit.bind(db.encoding)
  vi.spyOn(db.encoding, 'commit').mockImplementationOnce((...args) => {
    connection.database.prepare('UPDATE annotations SET note = ? WHERE book_id = ? AND id = ?')
      .run('并发保存的笔记', id, 'n')
    commit(...args)
  })
  await expect(run()).rejects.toMatchObject({ code: 'CANCELLED' })
  expect((await books.read(id)).text).toBe(before)
  expect(rows()).toMatchObject([{ start, end: start + 6, note: '并发保存的笔记' }])
  expect(await (await SearchCacheFiles.open(root)).inspectPublished(id)).toBeNull()
  expect(await run()).toMatchObject({ state: 'applied' })
  expect(await indexedMarks(db, id)).toContainEqual({ body: '并发保存的笔记', sourceId: expect.stringMatching(/^mark:note:/), offset: start + 1 })
})

it('候选与已有图书重复时保留原书，取消后可再次请求', async () => {
  const { book, db, source, books, run } = await fixture()
  const original = await books.read(book.id)
  await writeFile(source, text)
  await books.import(source)
  const controller = new AbortController()
  controller.abort()
  await expect(switchEncoding(root, db, workers, book.id, 'big5', controller.signal)).rejects.toMatchObject({ code: 'CANCELLED' })
  await expect(run('big5')).rejects.toMatchObject({ code: 'DUPLICATE_BOOK' })
  expect(await books.read(book.id)).toEqual(original)
  expect(await (await SearchCacheFiles.open(root)).inspectPublished(book.id)).toBeNull()
})

it('只接受已完成的导入清单，提交失败时还原，成功后不留下旧正文摘要', async () => {
  const { book, directory, run } = await fixture()
  const file = path.join(directory, POST_IMPORT_FILE)
  const pending = { schemaVersion: 1, bookId: book.id, contentHash: book.contentHash, pending: ['index'] }
  await writeFile(file, JSON.stringify(pending))
  await expect(run('big5')).rejects.toMatchObject({ code: 'CANCELLED' })
  const completed = JSON.stringify({ ...pending, pending: [] })
  await writeFile(file, completed)
  connection.database.exec(`CREATE TRIGGER fail_manifest AFTER UPDATE OF source_encoding ON books
    BEGIN UPDATE books SET cover_asset_id = 'absent' WHERE id = NEW.id; END`)
  await expect(run('big5')).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
  expect(await readFile(file, 'utf8')).toBe(completed)
  connection.database.exec('DROP TRIGGER fail_manifest')
  expect((await run('big5')).sourceEncoding).toBe('big5')
  expect(await readdir(directory)).not.toContain(POST_IMPORT_FILE)
})
