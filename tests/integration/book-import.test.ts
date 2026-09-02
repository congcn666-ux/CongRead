// @vitest-environment node
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import iconv from 'iconv-lite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BookImportService } from '../../src/main/services/book-import-service'
import { LibraryRepository } from '../../src/main/services/library-repository'

describe('书籍导入集成', () => {
  let root: string
  let sourcePath: string
  let userDataPath: string
  let library: LibraryRepository
  let service: BookImportService

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'congread-test-'))
    sourcePath = path.join(root, '山海.txt')
    userDataPath = path.join(root, 'user-data')
    library = new LibraryRepository(userDataPath)
    service = new BookImportService(userDataPath, library)
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('导入 GB18030、生成 UTF-8 副本并可持久读取', async () => {
    await writeFile(sourcePath, iconv.encode('山川\r\n\r\n湖海', 'gb18030'))
    const book = await service.import(sourcePath)
    expect(book.title).toBe('山海')
    expect(book.sourceEncoding).toBe('gb18030')
    expect((await service.read(book.id)).text).toBe('山川\n\n湖海')
    expect(await readFile(path.join(userDataPath, 'books', book.id, 'content.txt'), 'utf8')).toBe('山川\n\n湖海')
    expect((await new LibraryRepository(userDataPath).list())[0].id).toBe(book.id)
  })

  it('阻止重复内容进入书架', async () => {
    await writeFile(sourcePath, '相同内容', 'utf8')
    await service.import(sourcePath)
    const anotherPath = path.join(root, '另一名字.txt')
    await writeFile(anotherPath, '相同内容', 'utf8')
    await expect(service.import(anotherPath)).rejects.toMatchObject({ code: 'DUPLICATE_BOOK' })
    expect(await library.list()).toHaveLength(1)
  })

  it('删除书架项和应用副本，但保留用户原文件', async () => {
    await writeFile(sourcePath, '原文件不会被删除', 'utf8')
    const book = await service.import(sourcePath)
    await service.delete(book.id)
    expect(await library.list()).toEqual([])
    expect(await readFile(sourcePath, 'utf8')).toBe('原文件不会被删除')
    await expect(readFile(path.join(userDataPath, 'books', book.id, 'content.txt'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('持久化并约束最新阅读锚点', async () => {
    await writeFile(sourcePath, '一二三四五六七八九十', 'utf8')
    const book = await service.import(sourcePath)
    const updated = await library.updateProgress(book.id, 999)
    expect(updated.progress.anchorOffset).toBe(10)
    expect(updated.progress.percentage).toBe(100)
    expect(updated.lastReadAt).not.toBeNull()
  })
})
