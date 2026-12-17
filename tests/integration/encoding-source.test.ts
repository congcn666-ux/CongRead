// @vitest-environment node
import { link, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import iconv from 'iconv-lite'
import { createHash } from 'node:crypto'
import { withEncodingStage } from '../../src/main/formats/txt/encoding-stage'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DatabaseConnection } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { BookImportService } from '../../src/main/services/book-import-service'
import { POST_IMPORT_FILE } from '../../src/main/services/import/post-processing'
import { LibraryRepository } from '../../src/main/services/library-repository'

const text = '山川\n湖海'
const bytes = iconv.encode('山川\r\n湖海', 'gb18030')
const changed = iconv.encode('山川\r\n江海', 'gb18030')

describe.each(['json', 'sqlite'] as const)('%s TXT 重解码来源', (backend) => {
  let root: string, original: string, copy: string, directory: string, id: string
  let connection: DatabaseConnection | undefined
  let service: BookImportService

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'congread-encoding-'))
    const data = path.join(root, 'data')
    if (backend === 'sqlite') connection = new DatabaseConnection(path.join(root, 'test.sqlite')).open()
    const library = connection ? createSqliteRepositoryContext(connection).library : new LibraryRepository(data)
    service = new BookImportService(data, library)
    original = path.join(root, '山海.txt')
    await writeFile(original, bytes)
    id = (await service.import(original)).id
    directory = path.join(data, 'books', id)
    copy = path.join(directory, 'source.bin')
    await rm(path.join(directory, POST_IMPORT_FILE))
    await library.updateProgress(id, 3)
  })

  afterEach(async () => {
    connection?.close()
    connection = undefined
    await rm(root, { recursive: true, force: true })
  })

  async function checkReading(hasCopy: boolean) {
    expect(await service.read(id)).toMatchObject({ text, book: { sourceEncoding: 'gb18030', progress: { anchorOffset: 3 } } })
    expect(await readFile(path.join(directory, 'content.txt'))).toEqual(Buffer.from(text))
    expect((await readdir(directory)).sort()).toEqual(hasCopy ? ['content.txt', 'source.bin'] : ['content.txt'])
    expect(await readdir(path.dirname(directory))).toEqual([id])
  }

  it('跨块重建 BIG5 只生成临时正文，下游失败后清理并保留原书', async () => {
    const input = '繁體中文\r\n閱讀測試'.repeat(5000)
    const raw = iconv.encode(input, 'big5')
    const expected = input.replaceAll('\r\n', '\n')
    await writeFile(original, raw)
    const current = await service.import(original)
    const dir = path.join(root, 'data', 'books', current.id)
    const entries = await readdir(dir)
    const before = await service.read(current.id)
    await expect(withEncodingStage(path.join(root, 'data'), current, 'big5', new AbortController().signal,
      async ({ file, book }) => {
        expect(path.dirname(path.dirname(file))).toBe(dir)
        expect(await readFile(file, 'utf8')).toBe(expected)
        expect(book).toMatchObject({ sourceEncoding: 'big5', contentLength: expected.length,
          contentHash: createHash('sha256').update(expected).digest('hex') })
        expect(await service.read(current.id)).toEqual(before)
        throw new Error('停止发布')
      })).rejects.toThrow('停止发布')
    expect(await readdir(dir)).toEqual(entries)
    expect(await readFile(original)).toEqual(raw)
    expect(await readFile(path.join(dir, 'source.bin'))).toEqual(raw)
    expect(await service.read(current.id)).toEqual(before)
  })

  it('取消和错误编码均不会提交或留下临时文件', async () => {
    const { book } = await service.read(id)
    const controller = new AbortController()
    const run = () => withEncodingStage(path.join(root, 'data'), book, 'utf-8', controller.signal,
      async () => { throw new Error('不应进入发布') })
    await expect(run()).rejects.toMatchObject({ code: 'DECODE_FAILED' })
    controller.abort()
    await expect(run()).rejects.toMatchObject({ code: 'CANCELLED' })
    await checkReading(true)
  })

  it('原文件移走后仍可使用新导入的受控原始字节', async () => {
    await rm(original)
    expect(await service.encodingSource(id)).toBe('available')
    expect(await service.previewEncoding(id, 'gb18030')).toEqual({
      state: 'available', encoding: 'gb18030', text, truncated: false,
    })
    await expect(service.previewEncoding(id, 'utf-8')).rejects.toMatchObject({ code: 'DECODE_FAILED' })
    expect(await readFile(copy)).toEqual(bytes)
    await checkReading(true)
  })

  it('旧书并发补存只发布一份原始字节，原路径随后失效仍可用', async () => {
    await rm(copy)
    expect(await Promise.all([service.encodingSource(id), service.encodingSource(id)])).toEqual(['available', 'available'])
    expect(await readFile(copy)).toEqual(bytes)
    expect(await readFile(original)).toEqual(bytes)
    expect((await stat(copy)).nlink).toBe(1)
    await rm(original)
    expect(await service.encodingSource(id)).toBe('available')
    await checkReading(true)
  })

  it('旧书缺少原文件时保持可读，不从标准化正文伪造原始字节', async () => {
    await rm(copy)
    await rm(original)
    expect(await service.encodingSource(id)).toBe('missing')
    expect(await service.previewEncoding(id, 'big5')).toEqual({ state: 'missing' })
    await checkReading(false)
  })

  it('BIG5 候选直接从字节解码，预览不改动已保存的 GB18030 解码结果', async () => {
    const raw = iconv.encode('繁體中文\r\n閱讀測試', 'big5')
    await writeFile(original, raw)
    const book = await service.import(original)
    expect(book.sourceEncoding).toBe('gb18030')
    const before = await service.read(book.id)
    await rm(original)
    expect(await service.previewEncoding(book.id, 'big5', 9)).toEqual({
      state: 'available', encoding: 'big5', text: '繁體中文\n閱讀測試', truncated: false,
    })
    expect(await service.previewEncoding(book.id, 'big5', 6)).toEqual({
      state: 'available', encoding: 'big5', text: '繁體中文\n閱', truncated: true,
    })
    expect(await service.read(book.id)).toEqual(before)
  })

  it('限制预览长度且不拆分 UTF-16 代理对，非法参数不会触发旧书补存', async () => {
    await rm(copy)
    for (const [encoding, size] of [['utf8', 1], ['big5', 0], ['utf-8', 4097], ['utf-8', 0.5],
      ['gb18030', Infinity], ['gb18030', '2'], [null, 4], ['__proto__', 10]]) {
      await expect(service.previewEncoding(id, encoding, size)).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    }
    await checkReading(false)
    const prefix = '甲'.repeat(2047)
    await writeFile(original, prefix + '🚀' + '乙'.repeat(3000))
    const book = await service.import(original)
    expect(await service.previewEncoding(book.id, 'utf-8')).toEqual({
      state: 'available', encoding: 'utf-8', text: prefix, truncated: true,
    })
    expect(await service.previewEncoding(book.id, 'utf-8', 2049)).toMatchObject({ text: prefix + '🚀' })
    expect(await service.previewEncoding(book.id, 'utf-8', 4096)).toMatchObject({
      text: prefix + '🚀' + '乙'.repeat(2047), truncated: true,
    })
  })

  it('原路径被等长的另一份正文替换时拒绝补存', async () => {
    await rm(copy)
    await writeFile(original, changed)
    expect(await service.encodingSource(id)).toBe('mismatch')
    expect(await readFile(original)).toEqual(changed)
    await checkReading(false)
  })

  it('内部副本内容损坏时保留现有字节，即使原文件仍可用', async () => {
    await writeFile(copy, changed)
    expect(await service.encodingSource(id)).toBe('invalid')
    expect(await readFile(copy)).toEqual(changed)
    expect(await readFile(original)).toEqual(bytes)
    await checkReading(true)
  })

  it.each(['目录', '硬链接'])('拒绝并保留占用副本路径的%s', async (kind) => {
    await rm(copy)
    if (kind === '目录') await mkdir(copy)
    else await link(original, copy)
    expect(await service.encodingSource(id)).toBe('invalid')
    if (kind === '目录') expect(await readdir(copy)).toEqual([])
    else expect((await stat(original)).nlink).toBe(2)
    expect(await readFile(original)).toEqual(bytes)
    await checkReading(true)
  })
})
