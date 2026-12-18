// @vitest-environment node
import { createHash, randomUUID } from 'node:crypto'
import { access, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DatabaseConnection } from '../../src/main/db/connection'
import { coverPaths } from '../../src/main/db/covers'
import { createSqliteRepositoryContext, type SqliteRepositoryContext } from '../../src/main/db/repositories'
import { BookImportService } from '../../src/main/services/book-import-service'
import { publishedCacheAccess } from '../../src/main/services/search/cache-access'
import { PURGE_MANIFEST_FILE, TrashPurgeService } from '../../src/main/services/trash/purge-service'

const deletedTime = '2026-12-18T02:30:00.000Z'

async function exists(target: string): Promise<boolean> {
  try {
    await access(target)
    return true
  } catch {
    return false
  }
}

describe('F16-06 彻底删除：先移入临时垃圾目录，再事务删除数据库事实与索引', () => {
  let root: string
  let userData: string
  let sourcePath: string
  let connection: DatabaseConnection
  let context: SqliteRepositoryContext
  let importService: BookImportService
  let purgeService: TrashPurgeService

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'congread-trash-purge-'))
    userData = path.join(root, 'user-data')
    await mkdir(userData, { recursive: true })
    sourcePath = path.join(root, '原书.txt')
    connection = new DatabaseConnection(path.join(root, 'library.sqlite')).open()
    context = createSqliteRepositoryContext(connection, () => deletedTime)
    importService = new BookImportService(userData, context.library)
    purgeService = new TrashPurgeService(userData, context.books)
  })

  afterEach(async () => {
    context.close()
    await rm(root, { recursive: true, force: true })
  })

  it('先将书籍目录、自定义封面和搜索缓存移入临时垃圾目录，再在同一事务中级联删除数据库事实，原文件不受影响', async () => {
    const content = '第一章 启程\n\n小径通向山谷。'
    await writeFile(sourcePath, content, 'utf8')
    const book = await importService.import(sourcePath)

    // 写入关联数据：进度、章节、批注、标签、阅读会话、封面资产、导入记录与搜索缓存
    await context.library.updateProgress(book.id, 6)
    const tag = context.tags.create('游记')
    context.tags.setForBook(book.id, [tag.id])
    connection.database.prepare(`INSERT INTO chapters (
      id, book_id, parent_id, title, level, sort_order, locator_schema_version, locator_format,
      start_locator_json, end_locator_json, rule_version, hidden
    ) VALUES (?, ?, NULL, ?, 1, 0, 1, 'txt', ?, NULL, 1, 0)`).run(
      randomUUID(), book.id, '第一章 启程', JSON.stringify({ schemaVersion: 1, format: 'txt', offset: 0 }),
    )
    connection.database.prepare(`INSERT INTO annotations (
      id, book_id, kind, chapter_id, chapter_title, locator_schema_version, locator_format,
      start_locator_json, end_locator_json, quote, note, orphaned, created_at, updated_at
    ) VALUES (?, ?, 'bookmark', NULL, NULL, 1, 'txt', ?, NULL, '小径', NULL, 0, ?, ?)`).run(
      randomUUID(), book.id, JSON.stringify({ schemaVersion: 1, format: 'txt', offset: 7 }), deletedTime, deletedTime,
    )
    connection.database.prepare(`INSERT INTO reading_sessions (
      id, book_id, started_at, last_activity_at, ended_at, active_seconds, estimated_characters
    ) VALUES (?, ?, ?, ?, ?, 120, 300)`).run(randomUUID(), book.id, deletedTime, deletedTime, deletedTime)
    const jobId = randomUUID()
    connection.database.prepare(`INSERT INTO import_jobs (id, state, total_items, completed_items, created_at)
      VALUES (?, 'completed', 1, 1, ?)`).run(jobId, deletedTime)
    connection.database.prepare(`INSERT INTO import_items (
      id, job_id, item_index, source_name, source_path, format, state, book_id, content_hash, error_code, created_at, updated_at
    ) VALUES (?, ?, 0, '原书.txt', ?, 'txt', 'success', ?, ?, NULL, ?, ?)`).run(
      randomUUID(), jobId, sourcePath, book.id, book.contentHash, deletedTime, deletedTime,
    )

    const coverId = randomUUID()
    const coverBytes = Buffer.from('cover-original-bytes')
    const thumbBytes = Buffer.from('cover-thumb-bytes')
    const paths = coverPaths({ id: coverId, mediaType: 'image/png' })
    await mkdir(path.join(userData, 'covers'), { recursive: true })
    await writeFile(path.join(userData, paths.original), coverBytes)
    await writeFile(path.join(userData, paths.thumbnail), thumbBytes)
    context.covers.replace(book.id, {
      id: coverId,
      mediaType: 'image/png',
      original: { bytes: coverBytes.length, hash: createHash('sha256').update(coverBytes).digest('hex') },
      thumbnail: { bytes: thumbBytes.length, hash: createHash('sha256').update(thumbBytes).digest('hex') },
    })

    const searchCachePath = path.join(userData, 'search-cache', `${book.id}.sqlite`)
    await mkdir(path.dirname(searchCachePath), { recursive: true })
    await writeFile(searchCachePath, Buffer.from('search-cache-payload'))

    const receipt = await importService.delete(book.id)
    expect(receipt).toEqual({ bookId: book.id, deletedAt: deletedTime })

    let stageObserved = false
    const result = await purgeService.purgeBook(book.id, deletedTime, {
      afterStage: async (stagingDirectory) => {
        stageObserved = true
        // 严格顺序验证：事务提交前，内部文件已移入临时垃圾目录且原位置已空，但数据库记录仍在
        expect(path.dirname(stagingDirectory)).toBe(purgeService.trashRoot)
        expect(await exists(path.join(userData, 'books', book.id))).toBe(false)
        expect(await exists(searchCachePath)).toBe(false)
        expect(await exists(path.join(userData, paths.original))).toBe(false)
        expect(await exists(path.join(userData, paths.thumbnail))).toBe(false)

        expect(await readFile(path.join(stagingDirectory, 'book', 'content.txt'), 'utf8')).toBe(content)
        expect(await readFile(path.join(stagingDirectory, 'search-cache.sqlite'))).toEqual(Buffer.from('search-cache-payload'))
        expect(await readFile(path.join(stagingDirectory, 'covers', path.basename(paths.original)))).toEqual(coverBytes)
        expect(await readFile(path.join(stagingDirectory, 'covers', path.basename(paths.thumbnail)))).toEqual(thumbBytes)
        const manifest = JSON.parse(await readFile(path.join(stagingDirectory, PURGE_MANIFEST_FILE), 'utf8'))
        expect(manifest).toEqual({
          schemaVersion: 1,
          bookId: book.id,
          deletedAt: deletedTime,
          coverFiles: expect.arrayContaining([paths.original, paths.thumbnail]),
        })
        expect(connection.database.prepare('SELECT count(*) AS count FROM books WHERE id = ?').get(book.id)).toEqual({ count: 1 })
      },
    })

    expect(stageObserved).toBe(true)
    expect(result).toMatchObject({ bookId: book.id, deletedAt: deletedTime })
    for (const table of ['books', 'reading_progress', 'chapters', 'annotations', 'book_tags', 'reading_sessions', 'assets']) {
      const column = table === 'books' ? 'id' : 'book_id'
      expect(connection.database.prepare(`SELECT count(*) AS count FROM ${table} WHERE ${column} = ?`).get(book.id)).toEqual({ count: 0 })
    }
    expect(context.tags.list()).toEqual([tag])
    expect(connection.database.prepare('SELECT book_id AS bookId FROM import_items WHERE job_id = ?').get(jobId)).toEqual({ bookId: null })
    expect(await readFile(sourcePath, 'utf8')).toBe(content)
  })

  it('拒绝彻底删除在架书籍、过期删除时间和非法参数，不创建临时垃圾目录也不触碰原文件', async () => {
    await writeFile(sourcePath, '保留在架', 'utf8')
    const book = await importService.import(sourcePath)

    await expect(purgeService.purgeBook(book.id, deletedTime)).rejects.toMatchObject({ code: 'BOOK_NOT_FOUND' })
    await expect(purgeService.purgeBook('not-a-uuid', deletedTime)).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    await expect(purgeService.purgeBook(book.id, 'bad-time')).rejects.toMatchObject({ code: 'INVALID_REQUEST' })

    await importService.delete(book.id)
    await expect(purgeService.purgeBook(book.id, '2026-12-17T00:00:00.000Z')).rejects.toMatchObject({ code: 'INVALID_REQUEST' })

    expect(await exists(purgeService.trashRoot)).toBe(false)
    expect(await exists(path.join(userData, 'books', book.id, 'content.txt'))).toBe(true)
    expect(await readFile(sourcePath, 'utf8')).toBe('保留在架')
  })

  it('当书籍目录被替换为 junction 时拒绝彻底删除，不移动外部目录且保留数据库记录', async () => {
    await writeFile(sourcePath, '安全边界', 'utf8')
    const book = await importService.import(sourcePath)
    await importService.delete(book.id)

    const bookDir = path.join(userData, 'books', book.id)
    const externalDir = path.join(root, 'external-dir')
    await mkdir(externalDir, { recursive: true })
    await writeFile(path.join(externalDir, 'keep.txt'), 'untouched', 'utf8')
    await rm(bookDir, { recursive: true, force: true })
    await symlink(externalDir, bookDir, 'junction')

    await expect(purgeService.purgeBook(book.id, deletedTime)).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    expect(await readFile(path.join(externalDir, 'keep.txt'), 'utf8')).toBe('untouched')
    expect(connection.database.prepare('SELECT count(*) AS count FROM books WHERE id = ?').get(book.id)).toEqual({ count: 1 })
  })

  it('等待正在读取搜索缓存的租约释放后再移走缓存，无封面时同样可彻底删除', async () => {
    await writeFile(sourcePath, '并发读缓存', 'utf8')
    const book = await importService.import(sourcePath)
    const searchCachePath = path.join(userData, 'search-cache', `${book.id}.sqlite`)
    await mkdir(path.dirname(searchCachePath), { recursive: true })
    await writeFile(searchCachePath, Buffer.from('active-reader-cache'))
    await importService.delete(book.id)

    const releaseReader = publishedCacheAccess.tryRead(searchCachePath)
    expect(releaseReader).not.toBeNull()

    let finished = false
    const pending = purgeService.purgeBook(book.id, deletedTime).then(result => {
      finished = true
      return result
    })

    await new Promise(resolve => setTimeout(resolve, 40))
    expect(finished).toBe(false)
    expect(await exists(searchCachePath)).toBe(true)

    releaseReader!()
    const result = await pending
    expect(finished).toBe(true)
    expect(await exists(searchCachePath)).toBe(false)
    expect(await readdir(result.stagingDirectory)).toEqual(expect.arrayContaining([PURGE_MANIFEST_FILE, 'book', 'search-cache.sqlite']))
    expect(connection.database.prepare('SELECT count(*) AS count FROM books WHERE id = ?').get(book.id)).toEqual({ count: 0 })
  })
})
