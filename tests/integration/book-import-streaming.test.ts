// @vitest-environment node
import * as files from 'node:fs/promises'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import iconv from 'iconv-lite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TxtFormatAdapter } from '../../src/main/formats'
import { BookImportService } from '../../src/main/services/book-import-service'
import { digestCanonicalFile } from '../../src/main/services/import/digest'
import { LibraryRepository } from '../../src/main/services/library-repository'
import { MAX_BOOK_BYTES } from '../../src/shared/models'

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, readFile: vi.fn(actual.readFile) }
})
const actualFiles = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
let root: string, userData: string, filePath: string, library: LibraryRepository, service: BookImportService
beforeEach(async () => {
  root = await files.mkdtemp(path.join(os.tmpdir(), 'congread-stream-import-'))
  userData = path.join(root, 'user-data'); filePath = path.join(root, '长篇.txt')
  library = new LibraryRepository(userData); service = new BookImportService(userData, library)
  vi.mocked(files.readFile).mockReset().mockImplementation(actualFiles.readFile)
})
afterEach(async () => {
  vi.restoreAllMocks()
  await files.rm(root, { recursive: true, force: true })
})

describe('真实文件的流式导入与去重', () => {
  it('20MiB 文件在摘要、解析和写副本阶段均不整文件读取或拼接', async () => {
    const bytes = Buffer.alloc(MAX_BOOK_BYTES, 0x61)
    await files.writeFile(filePath, bytes)
    const expectedHash = createHash('sha256').update(bytes).digest('hex')
    vi.mocked(files.readFile).mockImplementation((...args) => {
      const requested = String(args[0])
      if (requested.endsWith('.txt') || requested.endsWith('source.bin')) throw new Error('whole-book readFile forbidden')
      return actualFiles.readFile(...args)
    })
    const originalConcat = Buffer.concat
    const concat = vi.spyOn(Buffer, 'concat').mockImplementation((chunks, totalLength) => {
      expect(chunks.reduce((size, chunk) => size + chunk.length, 0)).toBeLessThanOrEqual(65539)
      return originalConcat(chunks, totalLength)
    })
    const book = await service.import(filePath)
    expect(book.contentLength).toBe(MAX_BOOK_BYTES); expect(book.contentHash).toBe(expectedHash)
    expect(concat).not.toHaveBeenCalled()
    expect(vi.mocked(files.readFile).mock.calls.every(([requested]) => !String(requested).endsWith('.txt'))).toBe(true)
    concat.mockRestore(); vi.mocked(files.readFile).mockImplementation(actualFiles.readFile)
    // Buffer.equals verifies every byte without the assertion library expanding 20M indexed properties.
    expect((await actualFiles.readFile(path.join(userData, 'books', book.id, 'source.bin'))).equals(bytes)).toBe(true)
    expect((await actualFiles.readFile(path.join(userData, 'books', book.id, 'content.txt'))).equals(bytes)).toBe(true)
    expect((await actualFiles.readFile(filePath)).equals(bytes)).toBe(true)
  }, 15000)

  it.each(['utf-8', 'gb18030'] as const)('%s 在真实 64 KiB 边界拆开四字节字符与 CRLF 后保持正文一致', async encoding => {
    const block = 64 * 1024
    const raw = 'a'.repeat(block - 2) + '🌊' + 'b'.repeat(block - 3) + '\r\n岸边\r'
    const bytes = iconv.encode(raw, encoding)
    expect(bytes[block * 2 - 1]).toBe(13)
    await files.writeFile(filePath, bytes)
    const book = await service.import(filePath)
    const expected = raw.replace(/\r\n?/g, '\n')
    expect(book.contentLength).toBe(expected.length)
    expect(book.contentHash).toBe(createHash('sha256').update(expected).digest('hex'))
    expect((await service.read(book.id)).text).toBe(expected)
    expect((await files.readFile(path.join(userData, 'books', book.id, 'source.bin'))).equals(bytes)).toBe(true)
  })

  it('已写入首块副本时取消，清理暂存并允许原文件重试', async () => {
    const body = 'a'.repeat(65535) + '🌊海岸\r\n' + '夜'.repeat(65536)
    await files.writeFile(filePath, body)
    const controller = new AbortController()
    const original = TxtFormatAdapter.prototype.import
    let written = 0
    vi.spyOn(TxtFormatAdapter.prototype, 'import').mockImplementationOnce(function (this: TxtFormatAdapter, source, context) {
      let pass = 0
      return original.call(this, {
        ...source,
        async *readChunks(signal) {
          pass++
          for await (const bytes of source.readChunks!(signal)) {
            yield bytes
            if (pass === 2) {
              written = (await files.stat(path.join(context.temporaryDirectory, 'source.bin'))).size
              controller.abort()
              return
            }
          }
        },
      }, context)
    })
    service = new BookImportService(userData, library)
    await expect(service.import(filePath, { signal: controller.signal })).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(written).toBe(65536)
    expect(await library.list()).toEqual([])
    expect(await files.readdir(path.join(userData, 'books'))).toEqual([])
    expect(await files.readFile(filePath, 'utf8')).toBe(body)
    const book = await service.import(filePath)
    expect((await service.read(book.id)).text).toBe(body.replace('\r\n', '\n'))
  })

  it('跨编码、BOM、换行和文件名的重复在调用解析器/创建目录前被拒绝', async () => {
    await files.writeFile(filePath, '\uFEFF山川\r\n湖海\r')
    const book = await service.import(filePath), imported = vi.spyOn(TxtFormatAdapter.prototype, 'import')
    service = new BookImportService(userData, library)
    for (const bytes of [Buffer.from('山川\n湖海\n'), iconv.encode('山川\r湖海\r\n', 'gb18030')]) {
      const another = path.join(root, '不同名称.TXT')
      await files.writeFile(another, bytes)
      await expect(service.import(another)).rejects.toMatchObject({ code: 'DUPLICATE_BOOK' })
      expect(await files.readFile(another)).toEqual(bytes)
    }
    expect(imported).not.toHaveBeenCalled()
    expect(await files.readdir(path.join(userData, 'books'))).toEqual([book.id])
    expect(await library.list()).toHaveLength(1)
  })

  it('并发同内容导入最多提交一本，失败竞争者清理自己的目录且不损坏成功副本', async () => {
    await files.writeFile(filePath, '并发内容')
    const another = path.join(root, '另一名字.txt'); await files.writeFile(another, '并发内容')
    const results = await Promise.allSettled([service.import(filePath), service.import(another)])
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    expect(results.filter((result) => result.status === 'rejected')).toEqual([
      expect.objectContaining({ reason: expect.objectContaining({ code: 'DUPLICATE_BOOK' }) }),
    ])
    const [book] = await library.list()
    expect(await files.readdir(path.join(userData, 'books'))).toEqual([book.id])
    expect((await service.read(book.id)).text).toBe('并发内容')
  })

  it('提交前复核生成副本的实际摘要，等长损坏不能只靠元数据通过', async () => {
    await files.writeFile(filePath, '真实正文')
    const originalImport = TxtFormatAdapter.prototype.import
    vi.spyOn(TxtFormatAdapter.prototype, 'import').mockImplementation(async function (this: TxtFormatAdapter, source, context) {
      const result = await originalImport.call(this, source, context)
      await files.writeFile(path.join(context.temporaryDirectory, 'content.txt'), '错误正文')
      return result
    })
    service = new BookImportService(userData, library)
    await expect(service.import(filePath)).rejects.toMatchObject({ code: 'DECODE_FAILED' })
    expect(await library.list()).toEqual([])
    expect(await files.readdir(path.join(userData, 'books'))).toEqual([])
    expect(await files.readFile(filePath, 'utf8')).toBe('真实正文')
  })

  it('历史多 BOM 规则保持一致，正文保留的 U+FEFF 在副本校验时计入长度和摘要', async () => {
    await files.writeFile(filePath, '\uFEFF\uFEFF\uFEFF正文\r\n结尾')
    const book = await service.import(filePath), text = '\uFEFF正文\n结尾'
    expect(book.contentLength).toBe(text.length)
    expect(book.contentHash).toBe(createHash('sha256').update(text).digest('hex'))
    expect((await service.read(book.id)).text).toBe(text)
  })

  it('内部正文摘要拒绝不可读路径、无效 UTF-8 和取消，不透传系统错误', async () => {
    const signal = new AbortController().signal
    await expect(digestCanonicalFile('relative.txt', signal)).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    await expect(digestCanonicalFile(filePath, signal)).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    await files.writeFile(filePath, Buffer.from([0xff]))
    await expect(digestCanonicalFile(filePath, signal)).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    const controller = new AbortController(); controller.abort(new Error('private path secret'))
    await expect(digestCanonicalFile(filePath, controller.signal))
      .rejects.toMatchObject({ code: 'CANCELLED', message: '已取消导入。' })
  })
})
