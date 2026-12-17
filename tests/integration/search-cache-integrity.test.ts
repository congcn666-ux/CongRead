// @vitest-environment node
import { createHash, randomUUID } from 'node:crypto'
import * as files from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { build } from 'vite'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { DatabaseConnection } from '../../src/main/db/connection'
import { SearchCacheFiles } from '../../src/main/services/search/cache-files'
import { SearchRepository } from '../../src/main/services/search/repository'
import { chunkTxtDocument } from '../../src/main/services/search/txt-chunks'
import { verifyPublishedSearchCache } from '../../src/main/services/search/verify-cache'
import { assertSearchCacheIntegrity } from '../../src/main/services/search/integrity'
import { AppError } from '../../src/main/services/errors'
import { runIndexWorker } from '../../src/main/services/search/worker-client'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { BookImportService } from '../../src/main/services/book-import-service'
import { createIndexProcessor } from '../../src/main/services/search/index-processor'
import { MAX_CANONICAL_TEXT_UNITS } from '../../src/shared/models'

const workerFile = path.resolve('.vite/test-cache-integrity/index.cjs')
beforeAll(async () => {
  await build({ configFile: false, logLevel: 'silent', build: { ssr: path.resolve('src/main/services/search/worker-entry.ts'),
    outDir: path.dirname(workerFile), emptyOutDir: true, rollupOptions: { output: { format: 'cjs', entryFileNames: 'index.cjs' } } } })
}, 30_000)
let root: string, userData: string
beforeEach(async () => {
  root = await files.mkdtemp(path.join(tmpdir(), 'congread-cache-integrity-')); userData = path.join(root, 'data')
  await files.mkdir(userData)
})
afterEach(async () => { await files.rm(root, { recursive: true, force: true }) })
const hash = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')
async function fixture(text = '阅读星河🚀' + 'x'.repeat(4090) + '跨块文字\0结尾') {
  const book = { id: randomUUID(), contentHash: hash(text) }, cache = await SearchCacheFiles.open(userData)
  const workspace = await cache.create(book.id, book.contentHash), writable = new DatabaseConnection(workspace.filename, 1000, 'DELETE').open()
  try {
    function *chunks() {
      yield *chunkTxtDocument({ id: 'body', bookId: book.id, text, locator: { schemaVersion: 1, format: 'txt', offset: 0 } }, book.contentHash)
      yield *chunkTxtDocument({ id: 'title', bookId: book.id, text: '样书', locator: { schemaVersion: 1, format: 'txt', offset: 0 } }, book.contentHash, { field: 'title' })
    }
    new SearchRepository(writable).replaceBook(book, chunks())
  } finally { writable.close() }
  await workspace.publish(() => true); await workspace.cleanup()
  const file = (await cache.inspectPublished(book.id))!
  const mutate = (change: (database: DatabaseSync) => void) => {
    const writer = new DatabaseConnection(file.filename, 1000, 'DELETE').open()
    try { change(writer.database) } finally { writer.close() }
  }
  const verify = (signal = new AbortController().signal, progress?: (completed: number, total: number) => void) =>
    verifyPublishedSearchCache(userData, workerFile, book, signal, progress)
  return { book, cache, file, mutate, verify }
}

describe('SEARCH-CORE-06A 私有副本深度检查', () => {
  it('批注来源逐条匹配稳定 ID、起点和完整文本，并独立限制每条摘录和笔记的长度', async () => {
    const text = '阅读星河', book = { id: randomUUID(), contentHash: hash(text), chapterRevision: hash('批注') }
    const cache = await SearchCacheFiles.open(userData), working = await cache.create(book.id, book.contentHash)
    const writer = new DatabaseConnection(working.filename, 1000, 'DELETE').open()
    try {
      const repository = new SearchRepository(writer)
      const mark = { id: 'mark:quote:1', text: '星河', offset: 2 }
      const expected = { ...book, contentLength: text.length, chapters: [], marks: [mark] }
      function write(note: string) {
        const locator = { schemaVersion: 1 as const, format: 'txt' as const, offset: 0 }
        repository.replaceBook(book, [
          ...chunkTxtDocument({ id: 'body', bookId: book.id, text, locator }, book.contentHash),
          ...chunkTxtDocument({ id: mark.id, bookId: book.id, text: note, locator: { ...locator, offset: mark.offset } },
            book.contentHash, { field: 'note' }),
        ])
      }
      write(mark.text)
      assertSearchCacheIntegrity(writer, expected)
      for (const marks of [[], [mark, mark], [{ ...mark, id: 'other' }], [{ ...mark, offset: 1 }],
        [{ ...mark, text: '篡改' }], [mark, { ...mark, id: 'missing' }]]) {
        expect(() => assertSearchCacheIntegrity(writer, { ...expected, marks })).toThrow()
      }
      writer.database.exec("UPDATE search_chunks SET chunk_key='other' WHERE field='note'")
      expect(() => assertSearchCacheIntegrity(writer, expected)).toThrow()
      const oversized = '🚀'.repeat(500) + '字'
      write(oversized)
      assertSearchCacheIntegrity(writer, { ...expected, marks: undefined })
      expect(() => assertSearchCacheIntegrity(writer, { ...expected, marks: [{ ...mark, text: oversized }] })).toThrow()
    } finally { writer.close(); await working.cleanup() }
  })

  it('真实索引线程接受正文、标题和超过 16 个章节来源', async () => {
    const text = '山河'.repeat(100), book = { id: randomUUID(), contentHash: hash(text) }
    const chapterRevision = '3'.repeat(64)
    const cache = await SearchCacheFiles.open(userData), working = await cache.create(book.id, book.contentHash)
    try {
      const reserved = await working.assertOwned()
      const documents = [
        { field: 'body' as const, source: { id: 'body', bookId: book.id, text,
          locator: { schemaVersion: 1 as const, format: 'txt' as const, offset: 0 } } },
        { field: 'title' as const, source: { id: 'title', bookId: book.id, text: '目录样书',
          locator: { schemaVersion: 1 as const, format: 'txt' as const, offset: 0 } } },
        ...Array.from({ length: 17 }, (_, index) => ({ field: 'chapter' as const,
          source: { id: `chapter-${index}`, bookId: book.id, text: `第${index + 1}章`,
            locator: { schemaVersion: 1 as const, format: 'txt' as const, offset: index * 4 } } })),
      ]
      await runIndexWorker(workerFile, { schemaVersion: 1, filename: working.filename, dev: String(reserved.dev),
        ino: String(reserved.ino), bookId: book.id, contentHash: book.contentHash, chapterRevision, documents },
      new AbortController().signal, () => undefined)
      const connection = new DatabaseConnection(working.filename, 1000, 'DELETE').open()
      try {
        expect(new SearchRepository(connection).getStatus(book).state).toBe('ready')
        expect(new SearchRepository(connection).getStatus({ ...book, chapterRevision }).state).toBe('ready')
        expect(new SearchRepository(connection).getStatus({ ...book, chapterRevision: '4'.repeat(64) }))
          .toMatchObject({ state: 'stale', staleReason: 'facts-changed' })
        expect(connection.database.prepare("SELECT count(*) AS n FROM search_chunks WHERE field='chapter'").get()?.n).toBe(17)
        assertSearchCacheIntegrity(connection, { ...book, title: '目录样书', contentLength: text.length })
        const chapters = documents.slice(2).map(({ source }) => ({ id: source.id, title: source.text, offset: source.locator.offset }))
        const expected = { ...book, title: '目录样书', contentLength: text.length, chapterRevision, chapters }
        assertSearchCacheIntegrity(connection, expected)
        expect(() => assertSearchCacheIntegrity(connection, { ...expected, chapters: chapters.slice(1) })).toThrow()
        expect(() => assertSearchCacheIntegrity(connection, { ...expected,
          chapters: [...chapters, { id: 'missing-chapter', title: '缺失章', offset: 0 }] })).toThrow()
        connection.database.exec("UPDATE search_chunks SET body='篡改章节' WHERE field='chapter' AND source_id='chapter-0'; INSERT INTO search_fts(search_fts) VALUES('rebuild')")
        expect(() => assertSearchCacheIntegrity(connection, expected)).toThrow()
      } finally { connection.close() }
    } finally { await working.cleanup() }
  })

  it('真实导入书籍的检查不修改事实库、内部正文或用户原文件', async () => {
    const filename = path.join(root, 'original.txt'); await files.writeFile(filename, '原始阅读内容🚀')
    const connection = new DatabaseConnection(path.join(userData, 'facts.sqlite'), 1000, 'DELETE').open()
    try {
      const library = createSqliteRepositoryContext(connection).library
      const book = await new BookImportService(userData, library).import(filename)
      await createIndexProcessor(userData, library, workerFile)({ bookId: book.id, contentHash: book.contentHash },
        { signal: new AbortController().signal, reportProgress: () => true, enterCommit: () => true, enterFinalize: () => true })
      const facts = await files.readFile(connection.filename), canonical = path.join(userData, 'books', book.id, 'content.txt')
      const content = await files.readFile(canonical), original = await files.readFile(filename)
      expect(await verifyPublishedSearchCache(userData, workerFile, book, new AbortController().signal)).not.toBeNull()
      expect(await files.readFile(connection.filename)).toEqual(facts)
      expect(await files.readFile(canonical)).toEqual(content)
      expect(await files.readFile(filename)).toEqual(original)
      expect(await library.get(book.id)).toEqual(book)
    } finally { connection.close() }
  })

  it.each(['', '纯文本', '🚀\0跨块'.repeat(1800)])('有效 TXT 支持空正文、NUL 与 emoji，原缓存字节/身份不变：%#', async (text) => {
    const f = await fixture(text), before = await files.readFile(f.file.filename), progress: number[] = []
    const result = await f.verify(undefined, (completed, total) => { progress.push(completed); expect(total).toBe(3) })
    expect(result?.identity.ino).toBe(f.file.identity.ino)
    expect(progress).toEqual([0, 1, 2, 3])
    expect(await files.readFile(f.file.filename)).toEqual(before)
    const after = (await f.cache.inspectPublished(f.book.id))!
    // Reading may legitimately update access time; content timestamps and exact inode must not change.
    for (const key of ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'] as const) expect(after.identity[key]).toBe(f.file.identity[key])
    expect(await files.readdir(f.cache.directory)).toEqual([`${f.book.id}.sqlite`])
  })

  const changes: Record<string, (database: DatabaseSync) => void> = {
    'missing-postings': (db) => db.exec("INSERT INTO search_fts(search_fts,rowid,body) SELECT 'delete',id,body FROM search_chunks WHERE field='body'"),
    'extra-postings': (db) => db.exec("INSERT INTO search_fts(rowid,body) VALUES(999999,'多余索引词')"),
    'stale-postings': (db) => db.exec("UPDATE search_chunks SET body=replace(body,'阅读','浏览') WHERE field='body' AND chunk_index=0"),
    'body-hash': (db) => { db.exec("UPDATE search_chunks SET body=replace(body,'阅读','浏览') WHERE field='body' AND chunk_index=0"); db.exec("INSERT INTO search_fts(search_fts) VALUES('rebuild')") },
    'chunk-count': (db) => db.exec('UPDATE search_books SET chunk_count=chunk_count+1'),
    'index-version': (db) => db.exec('UPDATE search_books SET index_version=2'),
    'bad-locator': (db) => db.exec("UPDATE search_chunks SET locator_json='{}' WHERE field='title'"),
    'locator-bounds': (db) => db.exec("UPDATE search_chunks SET locator_json='{\"schemaVersion\":1,\"format\":\"txt\",\"offset\":999999}' WHERE field='title'"),
    'unknown-field': (db) => db.exec("UPDATE search_chunks SET field='unknown' WHERE field='title'"),
    'chunk-gap': (db) => db.exec("UPDATE search_chunks SET source_offset=source_offset+1 WHERE field='body' AND chunk_index=1"),
    'overlap-mismatch': (db) => { db.exec("UPDATE search_chunks SET body=substr(body,1,4095)||'zzzzzzzzzzzzzzzzzzzz' WHERE field='body' AND chunk_index=0"); db.exec("INSERT INTO search_fts(search_fts) VALUES('rebuild')") },
    'body-locator-gap': (db) => db.exec("UPDATE search_chunks SET locator_json='{\"schemaVersion\":1,\"format\":\"txt\",\"offset\":1}' WHERE field='body' AND chunk_index=0"),
    'missing-tail': (db) => { db.exec("DELETE FROM search_chunks WHERE field='body' AND chunk_index=1"); db.exec("UPDATE search_books SET chunk_count=(SELECT count(*) FROM search_chunks)"); db.exec("INSERT INTO search_fts(search_fts) VALUES('rebuild')") },
    'wrong-book': (db) => db.exec("UPDATE search_books SET content_hash='ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff'"),
    'extra-book': (db) => db.exec("INSERT INTO search_books(book_id,content_hash,index_version,updated_at,chunk_count,chapter_revision) VALUES('extra','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',1,'2026-10-11T00:00:00.000Z',0,'0000000000000000000000000000000000000000000000000000000000000000')"),
    'unknown-schema': (db) => db.exec('CREATE TABLE unrelated(value TEXT)'),
    'unknown-trigger': (db) => db.exec('CREATE TRIGGER hidden AFTER UPDATE ON search_books BEGIN SELECT 1; END'),
    'missing-fts-table': (db) => db.exec('DROP TABLE search_fts'),
    'wrong-tokenizer': (db) => { db.exec('DROP TABLE search_fts'); db.exec("CREATE VIRTUAL TABLE search_fts USING fts5(body,content='search_chunks',content_rowid='id',tokenize='unicode61')"); db.exec("INSERT INTO search_fts(search_fts) VALUES('rebuild')") },
    'oversized-body': (db) => db.prepare("UPDATE search_chunks SET body=? WHERE field='title'").run('x'.repeat(13000)),
    'oversized-locator': (db) => db.prepare("UPDATE search_chunks SET locator_json=? WHERE field='title'").run(' '.repeat(17000)),
    'orphan-chunk': (db) => { db.exec('PRAGMA foreign_keys=OFF'); db.exec("UPDATE search_chunks SET book_id='orphan' WHERE field='title'") },
  }
  it.each(Object.keys(changes))('识别 %s，损坏字节保留，不生成假 ready', async (name) => {
    const f = await fixture(); f.mutate(changes[name]!)
    const before = await files.readFile(f.file.filename)
    await expect(f.verify()).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    expect(await files.readFile(f.file.filename)).toEqual(before)
    expect(await files.readdir(f.cache.directory)).toEqual([`${f.book.id}.sqlite`])
  })

  it('SQLite 页损坏和非 SQLite 文件均失败，保留原文件', async () => {
    const f = await fixture(), bytes = await files.readFile(f.file.filename)
    bytes.fill(0xff, 4096, 8192); await files.writeFile(f.file.filename, bytes)
    await expect(f.verify()).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    expect(await files.readFile(f.file.filename)).toEqual(bytes)
    await files.writeFile(f.file.filename, 'unknown file')
    await expect(f.verify()).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    expect(await files.readFile(f.file.filename, 'utf8')).toBe('unknown file')
  })
  it('缺失缓存不初始化；开始前或检查阶段取消保留发布快照', async () => {
    const f = await fixture(), before = await files.readFile(f.file.filename), controller = new AbortController()
    controller.abort()
    await expect(f.verify(controller.signal)).rejects.toMatchObject({ code: 'CANCELLED' })
    const during = new AbortController()
    await expect(f.verify(during.signal, () => during.abort())).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(await files.readFile(f.file.filename)).toEqual(before)
    expect(await files.readdir(f.cache.directory)).toEqual([`${f.book.id}.sqlite`])
    await files.unlink(f.file.filename)
    expect(await f.verify()).toBeNull()
    expect(await files.readdir(f.cache.directory)).toEqual([])
  })
  it.each(['hardlink', 'sidecar'] as const)('拒绝 %s，不写或删除无法确认归属的文件', async (mode) => {
    const f = await fixture(), before = await files.readFile(f.file.filename), unknown = path.join(root, 'unknown.sqlite')
    if (mode === 'hardlink') await files.link(f.file.filename, unknown)
    else await files.writeFile(f.file.filename + '-wal', 'unknown sidecar')
    await expect(f.verify()).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    expect(await files.readFile(f.file.filename)).toEqual(before)
    if (mode === 'hardlink') expect(await files.readFile(unknown)).toEqual(before)
    else expect(await files.readFile(f.file.filename + '-wal', 'utf8')).toBe('unknown sidecar')
  })
  it('检查期间原缓存改变则拒绝已验证的旧快照，不能把其当作当前证明', async () => {
    const f = await fixture(); let modified = false
    await expect(f.verify(undefined, (phase) => {
      if (phase === 3 && !modified) { modified = true; f.mutate((db) => db.exec("UPDATE search_books SET updated_at='2026-10-11T00:00:00.000Z'")) }
    })).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    expect(modified).toBe(true)
    expect(await files.readdir(f.cache.directory)).toEqual([`${f.book.id}.sqlite`])
  })
  it('检查只在副本事务中执行，失败/取消回滚且 generation 和数据不变', async () => {
    const f = await fixture(), working = await f.cache.create(f.book.id, f.book.contentHash)
    await working.seedFrom((await f.cache.inspectPublished(f.book.id))!)
    const connection = new DatabaseConnection(working.filename, 1000, 'DELETE').open()
    try {
      const repository = new SearchRepository(connection, { readOnly: true }), generation = repository.getGeneration()
      const rows = connection.database.prepare('SELECT * FROM search_chunks').all()
      let checks = 0
      expect(() => assertSearchCacheIntegrity(connection, f.book, () => {
        if (++checks === 4) throw new AppError('CANCELLED', '取消')
      })).toThrow(AppError)
      expect(connection.database.isTransaction).toBe(false)
      assertSearchCacheIntegrity(connection, f.book)
      expect(repository.getGeneration()).toBe(generation)
      expect(connection.database.prepare('SELECT * FROM search_chunks').all()).toEqual(rows)
    } finally { connection.close(); await working.cleanup() }
  })
  it('线程拒绝未知检查模式、检查携带正文或增量更新', async () => {
    const f = await fixture(), working = await f.cache.create(f.book.id, f.book.contentHash)
    await working.seedFrom(f.file)
    const reserved = await working.assertOwned(), base = { schemaVersion: 1 as const, filename: working.filename,
      dev: String(reserved.dev), ino: String(reserved.ino), bookId: f.book.id, contentHash: f.book.contentHash, documents: [] }
    try {
      for (const extra of [{ mode: 'unknown' }, { mode: 'integrity', documents: [{ field: 'body', source: {} }] },
        { mode: 'integrity', update: { bookId: f.book.id, contentHash: f.book.contentHash, expectedContentHash: f.book.contentHash, expectedGeneration: 'generation', fields: ['title'] } }]) {
        await expect(runIndexWorker(workerFile, { ...base, ...extra } as never, new AbortController().signal, () => undefined)).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
      }
    } finally { await working.cleanup() }
  })
  it.each(['title', 'length', 'missing-title'] as const)('缓存内部自洽但当前 %s 事实不符仍拒绝，原缓存字节保留', async (mode) => {
    const text = '实际正文', f = await fixture(text)
    if (mode === 'missing-title') f.mutate((db) => {
      db.exec("DELETE FROM search_chunks WHERE field='title'; UPDATE search_books SET chunk_count=(SELECT count(*) FROM search_chunks); INSERT INTO search_fts(search_fts) VALUES('rebuild')")
    })
    const before = await files.readFile(f.file.filename)
    // The unqualified structural check still passes; current-fact comparison is a separate obligation.
    expect(await f.verify()).not.toBeNull()
    await expect(verifyPublishedSearchCache(userData, workerFile, { ...f.book,
      title: mode === 'title' ? '更新后的标题' : '样书', contentLength: text.length + (mode === 'length' ? 1 : 0) },
    new AbortController().signal)).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    expect(await files.readFile(f.file.filename)).toEqual(before)
    expect(await files.readdir(f.cache.directory)).toEqual([`${f.book.id}.sqlite`])
  })
  it.each([null, {}, { title: '样书' }, { title: '', contentLength: 1 }, { title: 'x'.repeat(1001), contentLength: 1 },
    { title: '\ud800', contentLength: 1 }, { title: '样书', contentLength: -1 }, { title: '样书', contentLength: 0.5 },
    { title: '样书', contentLength: MAX_CANONICAL_TEXT_UNITS + 1 }, { title: '样书', contentLength: 1, extra: true }])(
    '真实线程拒绝无效 expectedFacts %#', async (expectedFacts) => {
      const f = await fixture('正文'), working = await f.cache.create(f.book.id, f.book.contentHash)
      await working.seedFrom(f.file)
      try {
        const reserved = await working.assertOwned()
        await expect(runIndexWorker(workerFile, { schemaVersion: 1, filename: working.filename, dev: String(reserved.dev), ino: String(reserved.ino),
          bookId: f.book.id, contentHash: f.book.contentHash, documents: [], mode: 'integrity', expectedFacts } as never,
        new AbortController().signal, () => undefined)).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
      } finally { await working.cleanup() }
    })
})
