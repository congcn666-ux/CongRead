// @vitest-environment node
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import iconv from 'iconv-lite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { importSelection } from '../../src/main/services/import/selection'
import { TxtFormatAdapter } from '../../src/main/formats'
import { BookImportService } from '../../src/main/services/book-import-service'
import { LibraryRepository } from '../../src/main/services/library-repository'
import type { ImportSource } from '../../src/main/formats'

let root: string, userData: string, filePath: string, library: LibraryRepository, service: BookImportService
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'congread-probe-'))
  filePath = path.join(root, '伪装.txt'); userData = path.join(root, 'user-data')
  library = new LibraryRepository(userData); service = new BookImportService(userData, library)
})
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

describe('导入入口实际使用文件头', () => {
  it('多选逐个规范化为 ImportSource，保留选择顺序并隔离异常路径', async () => {
    const other = path.join(root, '第二册.TXT')
    await writeFile(filePath, '第一册')
    await writeFile(other, '第二册')
    const probe = vi.spyOn(TxtFormatAdapter.prototype, 'probe')
    try {
      const service = new BookImportService(userData, library)
      expect(await importSelection(service, [])).toBeNull()
      const selected = await importSelection(service, [root + path.sep + '.' + path.sep + '伪装.txt',
        'relative.txt', other, filePath])
      expect(selected).toMatchObject([
        { ok: true, value: { originalPath: filePath } },
        { ok: false, error: { code: 'INVALID_REQUEST' } },
        { ok: true, value: { originalPath: other } },
        { ok: false, error: { code: 'DUPLICATE_BOOK' } },
      ])
      // 第二组允许预读，探测完成顺序不影响上方的选择顺序和重复判定。
      const paths = probe.mock.calls.map(([source]) => source.filePath)
      expect(paths[0]).toBe(filePath)
      expect(paths.slice(1).sort()).toEqual([other, filePath].sort())
      for (const [source] of probe.mock.calls) {
        expect(source.fileName).toBe(path.basename(source.filePath))
        expect(source.byteLength).toBe(9)
        expect(source.header).toHaveLength(9)
        expect(source.readChunks).toBeTypeOf('function')
      }
    } finally { probe.mockRestore() }
  })

  it.each([
    ['PDF', Buffer.from('%PDF-1.7\nThis entire fake PDF is printable ASCII')],
    ['EPUB/ZIP', Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), Buffer.from('mimetypeapplication/epub+zip')])],
    ['截断 PDF', Buffer.from('%PDF')], ['截断 ZIP', Buffer.from([0x50, 0x4b, 3])],
    ['截断编码', Buffer.from([0x81, 0x30, 0x81])], ['空文件', Buffer.alloc(0)],
  ])('%s 被拒绝且不创建临时资产或记录，也不改动原文件', async (_format, bytes) => {
    await writeFile(filePath, bytes)
    await expect(service.import(filePath)).rejects.toMatchObject({ code: bytes.length ? 'DECODE_FAILED' : 'EMPTY_FILE' })
    await expect(readdir(path.join(userData, 'books'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await library.list()).toEqual([]); expect(await readFile(filePath)).toEqual(bytes)
  })

  it('完整解析继续拒绝文件头之外的二进制和 EOF 截断，不只信任可读前缀', async () => {
    for (const suffix of [Buffer.from([0]), Buffer.from([0xff]), Buffer.from([0x81, 0x30, 0x81])]) {
      const bytes = Buffer.concat([Buffer.alloc(5000, 0x61), suffix])
      await writeFile(filePath, bytes)
      await expect(service.import(filePath)).rejects.toMatchObject({ code: 'DECODE_FAILED' })
      expect(await library.list()).toEqual([])
      await expect(readdir(path.join(userData, 'books'))).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readFile(filePath)).toEqual(bytes)
    }
  })

  it('UTF-8/GB18030 字符跨采样边界后仍产生正确正文和编码', async () => {
    for (const encoding of ['utf-8', 'gb18030'] as const) {
      const text = `${'a'.repeat(4095)}山𠀀\n后文`
      const bytes = encoding === 'utf-8' ? Buffer.from(text) : iconv.encode(text, encoding)
      await writeFile(filePath, bytes)
      const book = await service.import(filePath)
      expect(book.sourceEncoding).toBe(encoding); expect((await service.read(book.id)).text).toBe(text)
      await service.delete(book.id)
    }
  })

  it('直接调用适配器跳过 probe 或伪造可读文件头也无法导入 PDF', async () => {
    const bytes = Buffer.from('%PDF-1.7\nprintable but not TXT')
    await writeFile(filePath, bytes)
    const adapter = new TxtFormatAdapter({ read: async () => { throw new Error('not used') } })
    const source: ImportSource = { filePath, fileName: '伪装.txt', byteLength: bytes.length,
      header: Buffer.alloc(bytes.length, 0x61) }
    await expect(adapter.probe(source)).resolves.toEqual({ matched: true, format: 'txt' })
    await expect(adapter.import(source, { temporaryDirectory: path.join(root, 'not-created'),
      signal: new AbortController().signal, reportProgress: () => undefined }))
      .rejects.toMatchObject({ code: 'INVALID_CONTENT' })
    expect(await readFile(filePath)).toEqual(bytes)
    await expect(readdir(path.join(root, 'not-created'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
