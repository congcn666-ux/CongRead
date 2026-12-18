// @vitest-environment node
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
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
    expect(await readFile(path.join(userDataPath, 'books', book.id, 'source.bin')))
      .toEqual(iconv.encode('山川\r\n\r\n湖海', 'gb18030'))
    expect((await new LibraryRepository(userDataPath).list())[0].id).toBe(book.id)
  })

  it('阻止重复内容进入书架', async () => {
    await writeFile(sourcePath, '相同内容', 'utf8')
    await service.import(sourcePath)
    const anotherPath = path.join(root, '另一名字.txt')
    await writeFile(anotherPath, '相同内容', 'utf8')
    await expect(service.import(anotherPath)).rejects.toMatchObject({ code: 'DUPLICATE_BOOK' })
    expect(await library.list()).toHaveLength(1)
    expect(await readdir(path.join(userDataPath, 'books'))).toHaveLength(1)
  })

  it('不同编码、BOM 和换行仍沿用标准化正文摘要去重，并保持原文件', async () => {
    const bytes = Buffer.from('\uFEFF相同\r\n内容')
    await writeFile(sourcePath, bytes)
    const book = await service.import(sourcePath)
    const duplicate = path.join(root, '另一编码.txt'), duplicateBytes = iconv.encode('相同\n内容', 'gb18030')
    await writeFile(duplicate, duplicateBytes)
    await expect(service.import(duplicate)).rejects.toMatchObject({ code: 'DUPLICATE_BOOK' })
    expect(await readdir(path.join(userDataPath, 'books'))).toEqual([book.id])
    expect(await readFile(sourcePath)).toEqual(bytes); expect(await readFile(duplicate)).toEqual(duplicateBytes)
  })

  it('原文件移走后新书仍从内部副本读取，旧书缺少 source.bin 也可续读', async () => {
    await writeFile(sourcePath, '不依赖原文件')
    const book = await service.import(sourcePath)
    await rm(sourcePath)
    expect((await service.read(book.id)).text).toBe('不依赖原文件')
    await rm(path.join(userDataPath, 'books', book.id, 'source.bin'))
    expect((await service.read(book.id)).text).toBe('不依赖原文件')
  })

  it('旧书原路径误指向内部正文时不能将规范化内容补作来源', async () => {
    await writeFile(sourcePath, '\uFEFF第一章\r\n正文')
    const book = await service.import(sourcePath)
    const directory = path.join(userDataPath, 'books', book.id)
    await rm(path.join(directory, 'source.bin'))
    book.originalPath = path.join(directory, 'content.txt')
    await writeFile(path.join(userDataPath, 'library.json'), JSON.stringify({ schemaVersion: 1, books: [book] }))
    expect(await service.encodingSource(book.id)).toBe('invalid')
    expect(await readdir(directory)).not.toContain('source.bin')
    expect((await service.read(book.id)).text).toBe('第一章\n正文')
  })

  it('导入失败沿用 MVP 错误码且不残留临时书籍', async () => {
    await expect(service.import(path.join(root, 'missing.txt'))).rejects.toMatchObject({ code: 'FILE_NOT_FOUND' })
    const unsupported = path.join(root, 'book.epub'); await writeFile(unsupported, '文字')
    await expect(service.import(unsupported)).rejects.toMatchObject({ code: 'UNSUPPORTED_FILE' })
    await writeFile(sourcePath, Buffer.from([0, 1, 2]))
    await expect(service.import(sourcePath)).rejects.toMatchObject({ code: 'DECODE_FAILED' })
    await expect(readdir(path.join(userDataPath, 'books'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('删除书架项和应用副本，但保留用户原文件', async () => {
    await writeFile(sourcePath, '原文件不会被删除', 'utf8')
    const book = await service.import(sourcePath)
    await expect(service.delete(book.id)).resolves.toBe(true)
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
