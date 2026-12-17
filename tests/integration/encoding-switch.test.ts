// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import iconv from 'iconv-lite'
import { build } from 'vite'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { DatabaseConnection } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { BookImportService } from '../../src/main/services/book-import-service'
import { recoverEncodingSwitches, switchEncoding } from '../../src/main/services/encoding-switch'
import { POST_IMPORT_FILE } from '../../src/main/services/import/post-processing'
import { SearchCacheFiles } from '../../src/main/services/search/cache-files'
import { captureChapterSearchSources } from '../../src/main/services/search/chapter-sources'
import { assertSearchCacheIntegrity } from '../../src/main/services/search/integrity'

const workers = path.resolve('.vite/encoding-switch-workers')
const text = '第一章 繁體中文\n\n閱讀測試\n\n第二章 閱讀測試\n\n繁體中文'
const raw = iconv.encode(text.replaceAll('\n', '\r\n'), 'big5')
let root: string, connection: DatabaseConnection
beforeAll(async () => {
  for (const [folder, name] of [['chapters', 'chapter'], ['search', 'search']]) {
    await build({ configFile: false, logLevel: 'silent', build: {
      ssr: path.resolve('src/main/services', folder, 'worker-entry.ts'), outDir: workers, emptyOutDir: false,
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
  const run = (encoding: 'big5' | 'gb18030') => switchEncoding(root, db, workers, book.id, encoding, new AbortController().signal)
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
