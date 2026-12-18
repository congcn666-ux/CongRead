// @vitest-environment node
import * as files from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { epubEntries, epubFixture } from '../fixtures/epub'
import { fixtureZip } from '../fixtures/epub/zip'
import { DatabaseConnection } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { EpubBookStore } from '../../src/main/formats/epub/store'
import { BookImportService } from '../../src/main/services/book-import-service'
import { recoverImports } from '../../src/main/services/import/recovery'
import { IMPORT_INTENT_FILE, ImportWorkspace } from '../../src/main/services/import/workspace'

async function listDirSafe(target: string): Promise<string[]> {
  try {
    return await files.readdir(target)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return []
    throw error
  }
}

describe('F19-09 EPUB 损坏、加密、不兼容与资源缺失状态及零半导入残留', () => {
  let root: string
  let userData: string
  let dbPath: string
  let connection: DatabaseConnection | null = null

  beforeEach(async () => {
    root = await files.mkdtemp(path.join(tmpdir(), 'congread-epub-errors-'))
    userData = path.join(root, 'user-data')
    await files.mkdir(userData, { recursive: true })
    dbPath = path.join(userData, 'congread.sqlite')
  })

  afterEach(async () => {
    connection?.close()
    connection = null
    await files.rm(root, { recursive: true, force: true })
  })

  async function assertCleanLibrary(conn: DatabaseConnection) {
    const counts = conn.run(db => ({
      books: Number((db.prepare('SELECT COUNT(*) AS c FROM books').get() as { c: number }).c),
      progress: Number((db.prepare('SELECT COUNT(*) AS c FROM reading_progress').get() as { c: number }).c),
      assets: Number((db.prepare('SELECT COUNT(*) AS c FROM assets').get() as { c: number }).c),
      annotations: Number((db.prepare('SELECT COUNT(*) AS c FROM annotations').get() as { c: number }).c),
    }))
    expect(counts).toEqual({ books: 0, progress: 0, assets: 0, annotations: 0 })
    expect(await listDirSafe(path.join(userData, 'books'))).toEqual([])
    expect(await listDirSafe(path.join(userData, 'covers'))).toEqual([])
    expect(await listDirSafe(path.join(userData, 'search-cache'))).toEqual([])
  }

  it.each([
    ['malformedOpf', () => epubFixture('malformedOpf'), 'DECODE_FAILED', '文件内容损坏或与所选格式不符。'],
    ['truncated', () => epubFixture('truncated'), 'DECODE_FAILED', '文件内容损坏或与所选格式不符。'],
    ['missingChapter', () => epubFixture('missingChapter'), 'DECODE_FAILED', '文件内容损坏或与所选格式不符。'],
    ['notZipFakeEpub', () => Buffer.from('not a zip epub payload'.repeat(4)), 'DECODE_FAILED', '文件内容损坏或与所选格式不符。'],
    ['encrypted', () => epubFixture('encrypted'), 'DRM_NOT_SUPPORTED', '暂不支持受 DRM 保护的书籍。'],
    ['rightsXmlDrm', () => fixtureZip([...epubEntries('epub3'), ['META-INF/rights.xml', '<rights/>']]), 'DRM_NOT_SUPPORTED', '暂不支持受 DRM 保护的书籍。'],
    ['unsupportedVersion', () => fixtureZip(epubEntries('epub3').map(([p, c]) =>
      p === 'OPS/book.opf' ? [p, String(c).replace('version="3.0"', 'version="4.0"')] : [p, c])), 'UNSUPPORTED_FILE', '暂不支持此文件格式。'],
    ['unsupportedSpineMedia', () => fixtureZip(epubEntries('epub3').map(([p, c]) =>
      p === 'OPS/book.opf' ? [p, String(c).replace('id="a" href="text/a.xhtml" media-type="application/xhtml+xml"', 'id="a" href="text/a.xhtml" media-type="image/svg+xml"')] : [p, c])), 'UNSUPPORTED_FILE', '暂不支持此文件格式。'],
    ['traversal', () => epubFixture('traversal'), 'FILE_NOT_READABLE', '所选路径不在允许的导入范围内。'],
    ['compressed', () => epubFixture('compressed'), 'FILE_TOO_LARGE', '文件超过 20 MB，暂时无法导入。'],
    ['emptyFile', () => Buffer.alloc(0), 'EMPTY_FILE', '文件中没有可阅读的内容。'],
  ] as const)('导入异常样本 %s 返回稳定错误 %s 且不留半导入记录', async (name, makeBytes, expectedCode, expectedMessage) => {
    connection = new DatabaseConnection(dbPath).open()
    const repositories = createSqliteRepositoryContext(connection)
    const epubStore = new EpubBookStore(userData)
    const service = new BookImportService(userData, repositories.library, undefined, {
      epubStore,
      covers: repositories.covers,
    })

    const sourcePath = path.join(root, `${name}.epub`)
    const raw = makeBytes()
    await files.writeFile(sourcePath, raw)

    await expect(service.import(sourcePath)).rejects.toMatchObject({
      code: expectedCode,
      message: expectedMessage,
    })
    // 原始文件不被修改
    expect((await files.readFile(sourcePath)).equals(raw)).toBe(true)
    await assertCleanLibrary(connection)
  })

  it('导入中途取消或发布失败时原子回滚，崩溃遗留临时目录由恢复流程彻底清理', async () => {
    connection = new DatabaseConnection(dbPath).open()
    const repositories = createSqliteRepositoryContext(connection)
    const epubStore = new EpubBookStore(userData)
    const service = new BookImportService(userData, repositories.library, undefined, {
      epubStore,
      covers: repositories.covers,
    })

    const sourcePath = path.join(root, 'valid.epub')
    const raw = epubFixture('epub3')
    await files.writeFile(sourcePath, raw)

    // 1. 取消信号在进入提交前中断，不留任何半导入记录
    await expect(service.import(sourcePath, { enterCommit: () => false })).rejects.toMatchObject({
      code: 'CANCELLED',
    })
    await assertCleanLibrary(connection)

    // 2. 数据库写入后 publish 阶段失败，自动回滚数据库记录并清理临时目录
    const blockedId = '44444444-4444-4444-8444-444444444444'
    const collisionDir = path.join(userData, 'books', blockedId)
    await files.mkdir(collisionDir, { recursive: true })
    await files.writeFile(path.join(collisionDir, 'obstacle.txt'), 'block rename')
    await expect(service.import(sourcePath, { itemId: blockedId })).rejects.toMatchObject({
      code: 'STORAGE_FAILED',
    })
    expect(await repositories.library.list()).toEqual([])
    expect(await listDirSafe(path.join(userData, 'books'))).toEqual([blockedId])
    await files.rm(collisionDir, { recursive: true, force: true })
    await assertCleanLibrary(connection)

    // 3. 模拟崩溃在 writeIntent 之后、publish 之前遗留半导入目录，启动恢复后零残留
    const crashedId = '55555555-5555-4555-8555-555555555555'
    const workspace = await ImportWorkspace.create(userData, crashedId, 'sqlite')
    await files.writeFile(path.join(workspace.temporaryDirectory, 'source.epub'), raw)
    await files.writeFile(path.join(workspace.temporaryDirectory, IMPORT_INTENT_FILE), JSON.stringify({
      version: 1,
      backend: 'sqlite',
      book: {
        id: crashedId,
        format: 'epub',
        title: '半导入',
        originalFileName: 'valid.epub',
        originalPath: sourcePath,
        sourceEncoding: 'utf-8',
        contentHash: 'f'.repeat(64),
        contentLength: 10,
        importedAt: '2026-01-01T00:00:00.000Z',
        lastReadAt: null,
        progress: { anchorOffset: 0, percentage: 0, updatedAt: null },
      },
    }))
    const recovered = await recoverImports(userData, repositories.library)
    expect(recovered).toEqual({ recovered: 0, cleaned: 1 })
    await assertCleanLibrary(connection)
  })

  it('资源缺失样本可正常导入和阅读，报告缺失资源并保留正文；已导入文件被破坏或替换时返回准确产品错误', async () => {
    connection = new DatabaseConnection(dbPath).open()
    const repositories = createSqliteRepositoryContext(connection)
    const epubStore = new EpubBookStore(userData)
    const service = new BookImportService(userData, repositories.library, undefined, {
      epubStore,
      covers: repositories.covers,
      prepareEpubCover: () => { throw new Error('broken cover decoder') },
    })

    const missingPath = path.join(root, 'missing-image.epub')
    await files.writeFile(missingPath, epubFixture('missingImage'))
    const imported = await service.import(missingPath)
    expect(imported.format).toBe('epub')

    const opened = await service.read(imported.id)
    expect(opened.epub?.missingResources).toContain('OPS/images/cover.png')
    expect(opened.epub?.chapters[0]?.html).toContain('data-epub-missing-src="OPS/images/cover.png"')
    expect(opened.epub?.chapters[0]?.visibleText).toContain('潮水在石阶上写了一行字。')
    expect(opened.epub?.chapters[1]?.visibleText).toContain('灯塔先眨了眼')

    // 模拟已导入文件磁盘损坏（被截断）
    const storedEpub = path.join(userData, 'books', imported.id, 'source.epub')
    epubStore.evict(imported.id)
    await files.writeFile(storedEpub, epubFixture('truncated'))
    await expect(service.read(imported.id)).rejects.toMatchObject({
      code: 'DECODE_FAILED',
      message: '文件内容损坏或与所选格式不符。',
    })

    // 模拟已导入文件被替换为加密包
    epubStore.evict(imported.id)
    await files.writeFile(storedEpub, epubFixture('encrypted'))
    await expect(service.read(imported.id)).rejects.toMatchObject({
      code: 'DRM_NOT_SUPPORTED',
      message: '暂不支持受 DRM 保护的书籍。',
    })

    // 模拟已导入文件丢失
    epubStore.evict(imported.id)
    await files.rm(storedEpub)
    await expect(service.read(imported.id)).rejects.toMatchObject({
      code: 'STORAGE_FAILED',
      message: '书籍内容已丢失或损坏，无法打开。',
    })
  })
})
