// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createPdfLocator } from '../../src/shared/locator'
import { DatabaseConnection } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { BookFormatAdapterRegistry, PdfBookStore, PdfFormatAdapter } from '../../src/main/formats'
import { BookImportService } from '../../src/main/services/book-import-service'
import { recoverImports } from '../../src/main/services/import/recovery'
import { ImportWorkspace } from '../../src/main/services/import/workspace'
import { pdfFixture } from '../fixtures/pdf'

const tempDirs: string[] = []
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function makeTempDir() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'congread-pdf-f2108-'))
  tempDirs.push(dir)
  return dir
}

describe('F21-08 PDF 导入存储、进度持久化、重启续读与恢复', () => {
  it('完成 PDF 导入、去重、受控读取、PdfLocator 进度持久化并在重开数据库后完整续读', async () => {
    const root = await makeTempDir()
    const userData = path.join(root, 'user-data')
    await mkdir(userData, { recursive: true })
    const dbPath = path.join(userData, 'congread.sqlite')
    const sourcePath = path.join(root, 'harbor-guide.pdf')
    const sourceContent = pdfFixture('outline')
    const sourceBytes = Buffer.from(sourceContent, 'utf8')
    await writeFile(sourcePath, sourceBytes)

    // 确认 PdfFormatAdapter 可正常注册进 BookFormatAdapterRegistry
    const store = new PdfBookStore(userData)
    const registry = new BookFormatAdapterRegistry([new PdfFormatAdapter(store)])
    expect(registry.get('pdf').format).toBe('pdf')

    let bookId: string
    const conn1 = new DatabaseConnection(dbPath).open()
    try {
      const ctx1 = createSqliteRepositoryContext(conn1)
      const service = new BookImportService(userData, ctx1.library)
      expect(service.formats).toContain('pdf')

      const imported = await service.import(sourcePath)
      bookId = imported.id
      expect(imported).toMatchObject({
        format: 'pdf',
        title: 'harbor-guide',
        originalFileName: 'harbor-guide.pdf',
        progress: {
          anchorOffset: 0,
          percentage: 0,
          locator: { schemaVersion: 1, format: 'pdf', pageIndex: 0 },
        },
      })

      // 按内容哈希去重
      const duplicatePath = path.join(root, 'renamed-copy.pdf')
      await writeFile(duplicatePath, sourceBytes)
      await expect(service.import(duplicatePath)).rejects.toMatchObject({ code: 'DUPLICATE_BOOK' })

      // 伪装 PDF 与空文件被拒绝
      const fakePdf = path.join(root, 'fake.pdf')
      await writeFile(fakePdf, 'not a pdf file')
      await expect(service.import(fakePdf)).rejects.toMatchObject({ code: 'DECODE_FAILED' })
      const emptyPdf = path.join(root, 'empty.pdf')
      await writeFile(emptyPdf, '')
      await expect(service.import(emptyPdf)).rejects.toMatchObject({ code: 'EMPTY_FILE' })

      // 读取内部副本字节，且原始文件保持不变
      const loaded = await service.read(bookId)
      expect(loaded.pdf?.bytes).toBeInstanceOf(Uint8Array)
      expect(Buffer.from(loaded.pdf!.bytes)).toEqual(sourceBytes)
      expect(await readFile(sourcePath)).toEqual(sourceBytes)

      // 持久化包含页码、归一化坐标与 quote 的 PdfLocator
      const savedLocator = createPdfLocator(1, { x: 0.15, y: 0.42 }, { exact: 'Page 2' })
      const updated = await ctx1.library.updateProgress(bookId, 0, savedLocator, 47.33)
      expect(updated.progress).toMatchObject({
        percentage: 47.33,
        locator: savedLocator,
      })
    } finally {
      conn1.close()
    }

    // 模拟冷重启：重新打开 SQLite 连接，核对 PDF 进度与副本读取完整恢复
    const conn2 = new DatabaseConnection(dbPath).open()
    try {
      const ctx2 = createSqliteRepositoryContext(conn2)
      const service2 = new BookImportService(userData, ctx2.library)
      const restored = await ctx2.library.get(bookId)
      expect(restored.format).toBe('pdf')
      expect(restored.progress).toMatchObject({
        percentage: 47.33,
        locator: {
          schemaVersion: 1,
          format: 'pdf',
          pageIndex: 1,
          x: 0.15,
          y: 0.42,
          quote: { exact: 'Page 2' },
        },
      })
      const loadedAgain = await service2.read(bookId)
      expect(Buffer.from(loadedAgain.pdf!.bytes)).toEqual(sourceBytes)
    } finally {
      conn2.close()
    }
  })

  it('支持 PDF 未发布导入工作区的冷启动恢复，且 PdfBookStore 拒绝符号链接越界', async () => {
    const root = await makeTempDir()
    const userData = path.join(root, 'user-data')
    await mkdir(userData, { recursive: true })
    const dbPath = path.join(userData, 'congread.sqlite')
    const conn = new DatabaseConnection(dbPath).open()
    try {
      const ctx = createSqliteRepositoryContext(conn)
      const id = randomUUID()
      const bytes = Buffer.from(pdfFixture('text'), 'utf8')
      const { createHash } = await import('node:crypto')
      const contentHash = createHash('sha256').update(bytes).digest('hex')
      const book = {
        id,
        format: 'pdf' as const,
        title: 'crash-recovered',
        author: null,
        description: null,
        originalFileName: 'crash-recovered.pdf',
        originalPath: path.join(root, 'crash-recovered.pdf'),
        sourceEncoding: 'utf-8' as const,
        contentHash,
        contentLength: bytes.byteLength,
        importedAt: new Date().toISOString(),
        lastReadAt: null,
        progress: { anchorOffset: 0, percentage: 0, updatedAt: null, locator: createPdfLocator(0) },
      }
      const workspace = await ImportWorkspace.create(userData, id, 'sqlite')
      await writeFile(path.join(workspace.temporaryDirectory, 'source.pdf'), bytes)
      await workspace.validateAssets([{ role: 'source', relativePath: 'source.pdf', mimeType: 'application/pdf' }])
      await workspace.queuePostProcessing(book)
      await workspace.writeIntent(book)
      await ctx.library.add(book)
      // 模拟在 workspace.publish() 之前崩溃，重启恢复应自动发布并可读
      const report = await recoverImports(userData, ctx.library)
      expect(report).toEqual({ recovered: 1, cleaned: 0 })

      const store = new PdfBookStore(userData)
      expect(Buffer.from(await store.readPdfBytes(id))).toEqual(bytes)
      await expect(store.readPdfBytes('../escape')).rejects.toMatchObject({ code: 'INVALID_REQUEST' })

      // 替换目录为 junction 时拒绝读取
      const outside = path.join(root, 'outside')
      await mkdir(outside, { recursive: true })
      await writeFile(path.join(outside, 'source.pdf'), bytes)
      const evilId = randomUUID()
      await symlink(outside, path.join(userData, 'books', evilId), 'junction')
      await expect(store.readPdfBytes(evilId)).rejects.toMatchObject({ code: 'PATH_NOT_ALLOWED' })
    } finally {
      conn.close()
    }
  })
})
