// @vitest-environment node
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createTestDatabase } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { EpubBookStore } from '../../src/main/formats'
import { BookImportService } from '../../src/main/services/book-import-service'
import { commitRestore } from '../../src/main/services/backup/commit-restore'
import { prepareRestoreCandidate } from '../../src/main/services/backup/candidate'
import { prepareRestoreSession } from '../../src/main/services/backup/restore-session'
import { collectBackupToTempArchive } from '../../src/main/services/backup/snapshot-collector'
import { epubFixture } from '../fixtures/epub'
import { pdfFixture } from '../fixtures/pdf'

function createProfile() {
  const storage = createTestDatabase()
  const context = createSqliteRepositoryContext(storage.connection)
  const importer = new BookImportService(storage.directory, context.library)
  return { ...storage, context, importer, profile: storage.directory, db: storage.connection.database }
}

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')

describe('Q04-04 多格式有效备份还原与书籍/笔记/进度全量比对', () => {
  let sourceLib: ReturnType<typeof createProfile>
  let destLib: ReturnType<typeof createProfile>

  beforeEach(() => {
    sourceLib = createProfile()
    destLib = createProfile()
  })

  afterEach(() => {
    sourceLib.dispose()
    destLib.dispose()
  })

  it('TXT/EPUB/PDF 混合书库备份还原后，书籍正文、多格式进度、书签/划线/笔记、标签、封面、会话与设置完全一致且原文件未改', async () => {
    const txtText = '第一章 星海\n长夜里灯塔照见航道，远山轮廓清晰。'
    const epubBytes = epubFixture('epub3')
    const pdfBytes = Buffer.from(pdfFixture('outline'), 'latin1')

    const txtSource = path.join(sourceLib.profile, '星海行记.txt')
    const epubSource = path.join(sourceLib.profile, '潮声手记.epub')
    const pdfSource = path.join(sourceLib.profile, '海港图册.pdf')
    await writeFile(txtSource, txtText, 'utf8')
    await writeFile(epubSource, epubBytes)
    await writeFile(pdfSource, pdfBytes)

    const txtBook = await sourceLib.importer.import(txtSource)
    const epubBook = await sourceLib.importer.import(epubSource)
    const pdfBook = await sourceLib.importer.import(pdfSource)

    // Seed progress for all three formats.
    const epubLocator = { schemaVersion: 1 as const, format: 'epub' as const, cfi: 'epubcfi(/6/4!/4/4/1:4)', spineIndex: 1 }
    const pdfLocator = { schemaVersion: 1 as const, format: 'pdf' as const, pageIndex: 2 }
    await sourceLib.context.library.updateProgress(txtBook.id, 12)
    await sourceLib.context.library.updateProgress(epubBook.id, 0, epubLocator, 66.5)
    await sourceLib.context.library.updateProgress(pdfBook.id, 0, pdfLocator, 66.67)

    // Seed bookmarks, highlight, underline and notes across formats.
    const highlightQuote = txtText.slice(7, 15)
    const noteQuote = txtText.slice(15, 21)
    await sourceLib.context.annotations.create(sourceLib.profile, {
      bookId: txtBook.id,
      contentHash: txtBook.contentHash,
      kind: 'bookmark',
      start: { schemaVersion: 1, format: 'txt', offset: 7 },
      end: null,
      quote: txtText.slice(7, 12),
      note: null,
    }, () => undefined)
    await sourceLib.context.annotations.create(sourceLib.profile, {
      bookId: txtBook.id,
      contentHash: txtBook.contentHash,
      kind: 'highlight',
      start: { schemaVersion: 1, format: 'txt', offset: 7 },
      end: { schemaVersion: 1, format: 'txt', offset: 15 },
      quote: highlightQuote,
      note: null,
    }, () => undefined)
    await sourceLib.context.annotations.create(sourceLib.profile, {
      bookId: txtBook.id,
      contentHash: txtBook.contentHash,
      kind: 'note',
      start: { schemaVersion: 1, format: 'txt', offset: 15 },
      end: { schemaVersion: 1, format: 'txt', offset: 21 },
      quote: noteQuote,
      note: 'TXT 批注内容',
    }, () => undefined)
    await sourceLib.context.annotations.create(sourceLib.profile, {
      bookId: epubBook.id,
      contentHash: epubBook.contentHash,
      kind: 'note',
      start: epubLocator,
      end: { ...epubLocator, cfi: 'epubcfi(/6/4!/4/4/1:10)' },
      quote: '灯塔先眨了眼',
      note: 'EPUB 批注内容',
    }, () => undefined, new EpubBookStore(sourceLib.profile))
    await sourceLib.context.annotations.create(sourceLib.profile, {
      bookId: pdfBook.id,
      contentHash: pdfBook.contentHash,
      kind: 'bookmark',
      start: pdfLocator,
      end: null,
      quote: 'Page 3',
      note: null,
    }, () => undefined)

    // Seed tags, cover, reading session, and reader settings.
    const tagSci = sourceLib.context.tags.create('海洋')
    const tagRef = sourceLib.context.tags.create('图册')
    sourceLib.context.tags.setForBook(txtBook.id, [tagSci.id])
    sourceLib.context.tags.setForBook(epubBook.id, [tagSci.id])
    sourceLib.context.tags.setForBook(pdfBook.id, [tagRef.id])
    await sourceLib.context.settings.update({ fontSize: 21, themeMode: 'sepia' })

    const coverId = randomUUID()
    const coverBytes = Buffer.from('fake-png-cover-bytes', 'utf8')
    await mkdir(path.join(sourceLib.profile, 'covers'), { recursive: true })
    await writeFile(path.join(sourceLib.profile, 'covers', `${coverId}.png`), coverBytes)
    await writeFile(path.join(sourceLib.profile, 'covers', `${coverId}-thumb.png`), coverBytes)
    const assetMeta = { bytes: coverBytes.byteLength, hash: sha256(coverBytes) }
    sourceLib.context.covers.replace(txtBook.id, {
      id: coverId,
      mediaType: 'image/png',
      original: assetMeta,
      thumbnail: assetMeta,
    })

    const now = new Date().toISOString()
    sourceLib.db.prepare('INSERT INTO reading_sessions VALUES (?,?,?,?,?,?,?)').run(randomUUID(), epubBook.id, now, now, now, 180, 12)

    // Save backup archive and restore into clean destination profile.
    const archivePath = path.join(destLib.profile, 'multiformat.congread-backup')
    await sourceLib.context.saveBackup!(sourceLib.profile, archivePath, '0.5.0', () => undefined)

    const session = await prepareRestoreSession(archivePath, {
      userDataPath: destLib.profile,
      connection: destLib.connection,
      appVersion: '0.5.0',
    })
    try {
      expect(session.plan.counts).toEqual({ new: 3, duplicate: 0, conflict: 0 })
      const result = await commitRestore(session, [])
      expect(result).toEqual({ new: 3, duplicate: 0, conflict: 0 })
      await session.snapshot.cleanup()
    } finally {
      await session.candidate.cleanup()
    }

    // Reopen destination DB from scratch to confirm durable persistence.
    destLib.connection.close()
    destLib.connection.open()
    const reopenedCtx = createSqliteRepositoryContext(destLib.connection)
    const reopenedImporter = new BookImportService(destLib.profile, reopenedCtx.library)

    const db = destLib.connection.database
    for (const table of ['reading_progress', 'annotations', 'reading_sessions', 'tags', 'book_tags', 'reader_settings']) {
      const sql = 'SELECT * FROM ' + table + ' ORDER BY 1, 2'
      expect(db.prepare(sql).all(), table).toEqual(sourceLib.db.prepare(sql).all())
    }
    const booksSql = 'SELECT * FROM books ORDER BY id'
    const expectedBooks = sourceLib.db.prepare(booksSql).all().map(book => ({
      ...book, original_path: null, cover_asset_id: book.cover_asset_id ? expect.any(String) : null,
    }))
    expect(db.prepare(booksSql).all()).toEqual(expectedBooks)
    expect(await readFile(path.join(destLib.profile, 'books', epubBook.id, 'source.epub'))).toEqual(epubBytes)
    const restoredBooks = await reopenedCtx.library.list()
    expect(restoredBooks).toHaveLength(3)
    const byId = new Map(restoredBooks.map((b) => [b.id, b]))

    expect(byId.get(txtBook.id)).toMatchObject({
      contentHash: txtBook.contentHash,
      progress: { anchorOffset: 12 },
    })
    expect(byId.get(epubBook.id)).toMatchObject({
      format: 'epub',
      title: '潮声手记',
      contentHash: epubBook.contentHash,
      progress: { percentage: 66.5, locator: epubLocator },
    })
    expect(byId.get(pdfBook.id)).toMatchObject({
      format: 'pdf',
      contentHash: pdfBook.contentHash,
      progress: { percentage: 66.67, locator: pdfLocator },
    })

    // Confirm all three books can be opened and read directly via BookImportService.
    const readTxt = await reopenedImporter.read(txtBook.id)
    expect(readTxt.text).toBe(txtText)
    const readEpub = await reopenedImporter.read(epubBook.id)
    expect(readEpub.epub?.chapters.length).toBeGreaterThanOrEqual(2)
    const readPdf = await reopenedImporter.read(pdfBook.id)
    expect(Buffer.from(readPdf.pdf!.bytes).equals(pdfBytes)).toBe(true)

    // Confirm bookmarks, highlights, and notes match across all three books.
    const txtBookmarks = await reopenedCtx.annotations.list({ bookId: txtBook.id, cursor: null, pageSize: 20 })
    const txtMarks = await reopenedCtx.annotations.listMarks({ bookId: txtBook.id, cursor: null, pageSize: 20 })
    const epubMarks = await reopenedCtx.annotations.listMarks({ bookId: epubBook.id, cursor: null, pageSize: 20 })
    const pdfBookmarks = await reopenedCtx.annotations.list({ bookId: pdfBook.id, cursor: null, pageSize: 20 })
    expect(txtBookmarks.items).toHaveLength(1)
    expect(txtBookmarks.items[0]!.quote).toContain('长夜里灯塔')
    expect(txtMarks.items.map((item) => ({ kind: item.kind, note: item.note, quote: item.quote }))).toEqual(
      expect.arrayContaining([
        { kind: 'highlight', note: null, quote: highlightQuote },
        { kind: 'note', note: 'TXT 批注内容', quote: noteQuote },
      ]),
    )
    expect(epubMarks.items).toHaveLength(1)
    expect(epubMarks.items[0]).toMatchObject({ kind: 'note', note: 'EPUB 批注内容', start: epubLocator })
    expect(pdfBookmarks.items).toHaveLength(1)
    expect(pdfBookmarks.items[0]).toMatchObject({ kind: 'bookmark', start: pdfLocator, quote: 'Page 3' })

    // Confirm settings, cover, tags, and reading sessions restored.
    expect(await reopenedCtx.settings.get()).toMatchObject({ fontSize: 21, themeMode: 'sepia' })
    expect(reopenedCtx.covers.current(txtBook.id)?.original.hash).toBe(sha256(coverBytes))
    expect((destLib.connection.database.prepare('SELECT COUNT(*) AS n FROM book_tags').get() as { n: number }).n).toBe(3)
    expect((destLib.connection.database.prepare('SELECT active_seconds FROM reading_sessions').get() as { active_seconds: number }).active_seconds).toBe(180)

    // Confirm preparing a second restore session against a library ALREADY holding EPUB/PDF succeeds (rollback snapshot works).
    const secondSession = await prepareRestoreSession(archivePath, {
      userDataPath: destLib.profile,
      connection: destLib.connection,
      appVersion: '0.5.0',
    })
    try {
      expect(secondSession.plan.counts).toEqual({ new: 0, duplicate: 3, conflict: 0 })
    } finally {
      await secondSession.candidate.cleanup()
      await secondSession.snapshot.cleanup()
    }

    // Confirm original user source files were never mutated.
    expect(await readFile(txtSource, 'utf8')).toBe(txtText)
    expect((await readFile(epubSource)).equals(epubBytes)).toBe(true)
    expect((await readFile(pdfSource)).equals(pdfBytes)).toBe(true)
  })

  it.each([
    ['epub', 'source.epub'],
    ['pdf', 'source.pdf'],
  ] as const)('缺少 %s 受控主文件时拒绝生成残缺备份并清理暂存目录', async (format, filename) => {
    const filePath = path.join(sourceLib.profile, format === 'epub' ? 'sample.epub' : 'sample.pdf')
    await writeFile(filePath, format === 'epub' ? epubFixture('epub3') : Buffer.from(pdfFixture('text'), 'latin1'))
    const book = await sourceLib.importer.import(filePath)
    const stagingRoot = path.join(sourceLib.profile, 'backup-staging')

    // Missing primary file must fail staging cleanly.
    await rm(path.join(sourceLib.profile, 'books', book.id, filename))
    await expect(collectBackupToTempArchive({
      userDataPath: sourceLib.profile,
      connection: sourceLib.connection,
      appVersion: '0.5.0',
      stagingRoot,
    })).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    expect(await readdir(stagingRoot)).toEqual([])
  })

  it.each(['epub', 'pdf'] as const)('%s 数据库摘要被篡改时候选校验拒绝导入', async format => {
    const file = path.join(sourceLib.profile, 'check.' + format)
    await writeFile(file, format === 'epub' ? epubFixture('epub3') : Buffer.from(pdfFixture('text'), 'latin1'))
    await sourceLib.importer.import(file)
    sourceLib.db.exec("UPDATE books SET content_hash = lower(hex(zeroblob(32)))")
    const archive = path.join(destLib.profile, 'bad-hash.congread-backup')
    await sourceLib.context.saveBackup!(sourceLib.profile, archive, '0.5.0', () => undefined)
    await expect(prepareRestoreCandidate(archive)).rejects.toThrow(/正文摘要/)
  })
})
