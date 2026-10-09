// @vitest-environment node
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import iconv from 'iconv-lite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TxtFormatAdapter, type ImportContext, type ImportSource } from '../../src/main/formats'
import { ImportError, toImportFailure } from '../../src/main/services/import/errors'
import type { Book, BookContent } from '../../src/shared/models'
import { MAX_BOOK_BYTES } from '../../src/shared/models'
import { createTxtLocator, type TxtLocator } from '../../src/shared/locator'

let root: string, sourcePath: string, work: string
const unavailableRead = vi.fn<() => Promise<BookContent>>()
const adapter = new TxtFormatAdapter({ read: unavailableRead })

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'congread-txt-adapter-'))
  sourcePath = path.join(root, '样书.TXT'); work = path.join(root, 'work')
  await mkdir(work)
  unavailableRead.mockReset()
})
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

async function source(bytes: Buffer, fileName = '样书.TXT'): Promise<ImportSource> {
  await writeFile(sourcePath, bytes)
  return { filePath: sourcePath, fileName, byteLength: bytes.byteLength, header: bytes.subarray(0, 4096) }
}
function context(signal = new AbortController().signal): ImportContext {
  return { temporaryDirectory: work, signal, reportProgress: vi.fn() }
}

describe('TXT 格式适配器的真实文件集成', () => {
  it.each(['utf-8', 'gb18030'] as const)('保留 %s 原始字节并生成兼容标准正文、元数据与 Locator', async (encoding) => {
    const bytes = encoding === 'utf-8' ? Buffer.from('\uFEFF山川\r\n湖海', 'utf8') : iconv.encode('山川\r\n湖海', encoding)
    const input = await source(bytes), current = context()
    await expect(adapter.probe(input)).resolves.toEqual({ matched: true, format: 'txt' })
    const result = await adapter.import(input, current)
    expect(result).toMatchObject({ format: 'txt', title: '样书', author: null, description: null,
      sourceEncoding: encoding, contentLength: 5, initialLocator: { schemaVersion: 1, format: 'txt', offset: 0 } })
    expect(result.assets.map(({ role, relativePath }) => [role, relativePath])).toEqual([
      ['source', 'source.bin'], ['content', 'content.txt'],
    ])
    expect(await readFile(path.join(work, 'source.bin'))).toEqual(bytes)
    expect(await readFile(path.join(work, 'content.txt'), 'utf8')).toBe('山川\n湖海')
    expect(await readFile(sourcePath)).toEqual(bytes)
    expect(current.reportProgress).toHaveBeenLastCalledWith(bytes.byteLength, bytes.byteLength)
    expect(Object.isFrozen(result)).toBe(true); expect(Object.isFrozen(result.assets)).toBe(true)
    expect(unavailableRead).not.toHaveBeenCalled()
  })

  it('拒绝空内容、二进制、空白和不支持格式，失败不修改原文件或生成解析资产', async () => {
    for (const [bytes, code] of [[Buffer.alloc(0), 'EMPTY_FILE'], [Buffer.from([0, 1, 2]), 'DECODE_FAILED'],
      [Buffer.from(' \r\n\t'), 'EMPTY_FILE']] as const) {
      const input = await source(bytes)
      await expect(adapter.import(input, context())).rejects.toMatchObject({ code })
      expect(await readdir(work)).toEqual([]); expect((await readFile(sourcePath)).equals(bytes)).toBe(true)
    }
    const input = await source(Buffer.from('文字'), '样书.pdf')
    await expect(adapter.probe(input)).resolves.toEqual({ matched: false })
    await expect(adapter.import(input, context())).rejects.toMatchObject({ code: 'UNSUPPORTED_FORMAT' })
    expect(await readdir(work)).toEqual([])
  })

  it('拒绝非法输入、超长文件头和超限大小，文件增长或缩短不会绕过声明边界', async () => {
    const input = await source(Buffer.from('actual-text'))
    for (const invalid of [{ ...input, filePath: 'relative.txt' }, { ...input, byteLength: -1 },
      { ...input, header: new Uint8Array(4097) }]) {
      await expect(adapter.import(invalid, context())).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    }
    await expect(adapter.import({ ...input, byteLength: MAX_BOOK_BYTES + 1 }, context()))
      .rejects.toMatchObject({ code: 'CONTENT_TOO_LARGE' })
    for (const byteLength of [input.byteLength - 1, input.byteLength + 1]) {
      await expect(adapter.import({ ...input, byteLength }, context())).rejects.toMatchObject({ code: 'FILE_NOT_READABLE' })
    }
    expect(await readdir(work)).toEqual([])
  })

  it('已取消和读取中的取消均使用固定错误，不透传 Abort reason 或留下解析资产', async () => {
    const bytes = Buffer.from('自建长文本。'.repeat(20000)), input = await source(bytes)
    for (const early of [true, false]) {
      const controller = new AbortController()
      const current = { ...context(controller.signal), reportProgress: vi.fn((completed: number) => {
        if (!early && completed > 0) controller.abort(new Error('C:/private/source.txt secret-body'))
      }) }
      if (early) controller.abort(new Error('C:/private/source.txt secret-body'))
      let caught: unknown
      try { await adapter.import(input, current) } catch (error) { caught = error }
      expect(caught).toBeInstanceOf(ImportError); expect(caught).toMatchObject({ code: 'CANCELLED' })
      expect(JSON.stringify(toImportFailure(caught))).not.toMatch(/private|secret-body/u)
      expect(await readdir(work)).toEqual([]); expect((await readFile(sourcePath)).equals(bytes)).toBe(true)
    }
  })

  it('工作资产使用排他创建，已有文件不会被覆盖', async () => {
    const input = await source(Buffer.from('正文'))
    await writeFile(path.join(work, 'source.bin'), '已存在的文件')
    await expect(adapter.import(input, context())).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    expect(await readFile(path.join(work, 'source.bin'), 'utf8')).toBe('已存在的文件')
    expect(await readdir(work)).toEqual(['source.bin'])
  })

  it('书籍读取方法使用内部副本，提供整书根导航、逻辑搜索文档和有界 Locator', async () => {
    const text = '内部正文\n无需原文件'
    const book: Book = { id: '11111111-1111-4111-8111-111111111111', title: '样书', originalFileName: '样书.txt',
      originalPath: 'Z:/unavailable.txt', sourceEncoding: 'utf-8', contentHash: 'a'.repeat(64), contentLength: text.length,
      importedAt: '2026-10-09T00:00:00.000Z', lastReadAt: null, progress: { anchorOffset: 0, percentage: 0, updatedAt: null } }
    const read = vi.fn(async (_bookId: string) => ({ book, text })), reader = new TxtFormatAdapter({ read })
    await expect(reader.getNavigation(book.id)).resolves.toEqual([
      { id: `${book.id}:root`, title: '样书', level: 0, order: 0, locator: createTxtLocator(0, text.length) },
    ])
    const documents = []
    for await (const document of reader.getSearchDocuments(book.id)) documents.push(document)
    expect(documents).toEqual([{ id: `${book.id}:content`, bookId: book.id, text, locator: createTxtLocator(0, text.length) }])
    const locator = createTxtLocator(text.length, text.length, { exact: '原文件' })
    const resolved = await reader.resolveLocator(book.id, locator)
    expect(resolved).toEqual(locator); expect(resolved).not.toBe(locator)
    expect(Object.isFrozen(resolved)).toBe(true); expect(Object.isFrozen(resolved.quote)).toBe(true)
    await expect(reader.resolveLocator(book.id, { ...locator, offset: text.length + 1 })).rejects.toThrow('Invalid TXT position')
    await expect(reader.resolveLocator(book.id, { schemaVersion: 1, format: 'pdf', pageIndex: 0 } as unknown as TxtLocator))
      .rejects.toThrow('Invalid TXT position')
    expect(read.mock.calls.every(([id]) => id === book.id)).toBe(true)
  })
})
