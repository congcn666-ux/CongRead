// @vitest-environment node
import { link, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import iconv from 'iconv-lite'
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

  it('原文件移走后仍可使用新导入的受控原始字节', async () => {
    await rm(original)
    expect(await service.encodingSource(id)).toBe('available')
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
    await checkReading(false)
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
