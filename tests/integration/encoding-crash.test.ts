// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { copyFile, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import iconv from 'iconv-lite'
import { build } from 'vite'
import { beforeAll, expect, it } from 'vitest'
import { createTestDatabase, DatabaseConnection } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { BookImportService } from '../../src/main/services/book-import-service'
import { recoverEncodingSwitches, switchEncoding } from '../../src/main/services/encoding-switch'
import { POST_IMPORT_FILE } from '../../src/main/services/import/post-processing'
import { SearchCacheFiles } from '../../src/main/services/search/cache-files'
import { captureChapterSearchSources } from '../../src/main/services/search/chapter-sources'
import { assertSearchCacheIntegrity } from '../../src/main/services/search/integrity'
import { createTxtLocator } from '../../src/shared/locator'
import { calculatePercentage } from '../../src/shared/models'

const workers = path.resolve('.vite/test-encoding-crash')
const titles = ['Chapter 1 First Light', 'Chapter 2 The Gate']
const text = titles[0] + '\n\n你好\n\n' + titles[1] + '\n\n0123456789abcdef unique reading position 1234567890abcdef\n世界'
const raw = Buffer.from(text.replaceAll('\n', '\r\n'))
const previous = iconv.decode(raw, 'gb18030').replaceAll('\r\n', '\n')

beforeAll(async () => {
  const services = path.resolve('src/main/services')
  await build({ configFile: false, logLevel: 'silent', build: {
    ssr: true, outDir: workers, rollupOptions: {
      input: {
        'chapter-worker': path.join(services, 'chapters/worker-entry.ts'),
        'search-worker': path.join(services, 'search/worker-entry.ts'),
        'encoding-worker': path.join(services, 'encoding-worker-entry.ts'),
        child: path.resolve('tests/fixtures/encoding-crash-child.ts'),
      },
      output: { format: 'cjs', entryFileNames: '[name].js' },
    },
  } })
}, 30_000)

it.for(['before', 'after'])('正文和索引已替换，在 SQLite COMMIT %s 时退出子进程，重启按代次恢复且幂等',
  { timeout: 30_000 }, async (stage, { onTestFinished }) => {
    const { connection, directory: root, dispose } = createTestDatabase()
    onTestFinished(dispose)
    const db = createSqliteRepositoryContext(connection)
    const source = path.join(root, '样本.txt')
    await writeFile(source, raw)
    const original = await new BookImportService(root, db.library).import(source)
    const { id } = original
    const directory = path.join(root, 'books', id)
    const manifest = path.join(directory, POST_IMPORT_FILE)
    await rm(manifest)

    // Start with an already published generation, including a usable previous search index.
    const signal = new AbortController().signal
    const initial = await switchEncoding(root, db, workers, id, 'gb18030', signal)
    expect(initial.state).toBe('applied')
    const start = previous.indexOf('unique')
    expect(start).toBe(text.indexOf('unique') + 1)
    await db.library.updateProgress(id, start)
    const bookmark = await db.annotations.create(root, { bookId: id, kind: 'bookmark',
      start: createTxtLocator(start, previous.length), end: null, quote: null, note: null }, () => {})
    const oldBook = await db.library.get(id)
    const oldChapters = captureChapterSearchSources(db.chapters, id)
    const completed = JSON.stringify({ schemaVersion: 1, bookId: id, contentHash: oldBook.contentHash, pending: [] })
    await writeFile(manifest, completed)
    const cache = await SearchCacheFiles.open(root)
    const index = (await cache.inspectPublished(id))!.filename
    const oldIndex = await readFile(index)
    db.close()

    const committed = stage === 'after'
    const child = spawnSync(process.execPath, [path.join(workers, 'child.js'), root, id, stage],
      { encoding: 'utf8', timeout: 20_000, windowsHide: true })
    expect(child.error).toBeUndefined()
    expect(child.status, child.stderr).toBe(committed ? 72 : 71)
    const markers = (await readdir(root)).filter(name => name.startsWith('.encoding-'))
    expect(markers).toHaveLength(1)
    const marker = path.join(root, markers[0])
    expect(await readFile(path.join(marker, 'previous.txt'), 'utf8')).toBe(previous)
    expect(await readFile(path.join(directory, 'content.txt'), 'utf8')).toBe(text)
    expect(await readFile(path.join(marker, POST_IMPORT_FILE), 'utf8')).toBe(completed)
    expect(await readdir(directory)).not.toContain(POST_IMPORT_FILE)
    expect((await readFile(index + '.previous')).equals(oldIndex)).toBe(true)
    expect(await readdir(cache.directory)).toContain(path.basename(index) + '.encoding')
    const nextIndex = await readFile(index)
    expect(nextIndex.equals(oldIndex)).toBe(false)

    const expected = committed ? text : previous
    const anchorOffset = expected.indexOf('unique')
    const expectedBook = committed ? { ...oldBook, sourceEncoding: original.sourceEncoding,
      contentHash: original.contentHash, contentLength: text.length,
      progress: { ...oldBook.progress, anchorOffset, percentage: calculatePercentage(anchorOffset, text.length) } } : oldBook
    for (let restart = 0; restart < 2; restart++) {
      const reopened = createSqliteRepositoryContext(connection.open())
      await recoverEncodingSwitches(root, reopened)
      expect(await new BookImportService(root, reopened.library).read(id)).toEqual({ book: expectedBook, text: expected })
      const chapters = committed
        ? captureChapterSearchSources(
          reopened.chapters, id,
          key => reopened.annotations.searchMarks(key),
          key => reopened.tags.searchTags(key),
          key => reopened.annotations.searchBookmarks(key),
          key => reopened.books.readAuthor(key),
        )
        : captureChapterSearchSources(reopened.chapters, id)
      if (committed) expect(markers[0]).toBe(`.encoding-${id}-${chapters.generation}.bak`)
      else expect(chapters).toEqual(oldChapters)
      const entries = chapters.documents.map(({ source }) => ({ id: source.id, title: source.text, offset: source.locator.offset }))
      expect(entries.map(entry => entry.title)).toEqual(titles)
      expect(entries.map(entry => entry.offset)).toEqual(titles.map(title => expected.indexOf(title)))
      const bookmarks = await reopened.annotations.list({ bookId: id, cursor: null, pageSize: 10 })
      expect(bookmarks.items).toEqual([{ ...bookmark, start: createTxtLocator(anchorOffset, expected.length),
        chapterId: entries[1].id, chapterTitle: titles[1], quote: expected.slice(anchorOffset) }])
      expect((await readFile(index)).equals(committed ? nextIndex : oldIndex)).toBe(true)
      const copy = path.join(root, 'check.sqlite')
      await copyFile(index, copy)
      const reader = new DatabaseConnection(copy, 1000, 'DELETE').open()
      try {
        assertSearchCacheIntegrity(reader, { ...expectedBook, chapterRevision: chapters.revision, chapters: entries })
      } finally { reader.close() }
      if (committed) expect(await readdir(directory)).not.toContain(POST_IMPORT_FILE)
      else expect(await readFile(manifest, 'utf8')).toBe(completed)
      expect((await readdir(root)).filter(name => name.startsWith('.encoding-'))).toEqual([])
      expect((await readdir(cache.directory)).filter(name => name.startsWith(id))).toEqual([path.basename(index)])
      expect(await readFile(source)).toEqual(raw)
      expect(await readFile(path.join(directory, 'source.bin'))).toEqual(raw)
      // Abrupt exit skips worker cleanup. A leftover staging directory must not retain any data.
      for (const parent of [directory, cache.directory]) {
        expect((await readdir(parent, { withFileTypes: true })).filter(entry => entry.isDirectory())).toEqual([])
      }
      reopened.close()
    }
  })
