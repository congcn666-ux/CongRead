// @vitest-environment node
import * as fs from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TxtFormatAdapter, type ImportContext, type ImportSource } from '../../src/main/formats'
import { BookImportService } from '../../src/main/services/book-import-service'
import { LibraryRepository } from '../../src/main/services/library-repository'

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return { ...actual, createReadStream: vi.fn(actual.createReadStream) }
})

let root: string, scope: string, filePath: string, userData: string, library: LibraryRepository
beforeEach(async () => {
  vi.mocked(fs.createReadStream).mockClear()
  root = await mkdtemp(path.join(os.tmpdir(), 'congread-import-security-'))
  scope = path.join(root, 'scope'); filePath = path.join(scope, '书籍.txt'); userData = path.join(root, 'user-data')
  await mkdir(scope); await writeFile(filePath, '只读原始正文')
  library = new LibraryRepository(userData)
})
afterEach(async () => { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }) })

describe('现有导入入口接入统一路径安全能力', () => {
  it('正常范围内导入使用已打开句柄，适配器不再按路径重开流', async () => {
    const service = new BookImportService(userData, library)
    const book = await service.import(filePath, { allowedRoot: scope })
    expect(fs.createReadStream).toHaveBeenCalledTimes(1)
    expect(fs.createReadStream).toHaveBeenCalledWith(path.join(userData, 'books', `${book.id}.tmp`, 'content.txt'),
      expect.objectContaining({ highWaterMark: 64 * 1024 }))
    expect(book.originalPath).toBe(await realpath(filePath))
    expect((await service.read(book.id)).text).toBe('只读原始正文')
    expect(await readFile(path.join(userData, 'books', book.id, 'source.bin'), 'utf8')).toBe('只读原始正文')
  })

  it('目录越界与 junction 越界拒绝后不创建书籍或修改原文件', async () => {
    const outside = path.join(root, 'outside'), external = path.join(outside, 'book.txt'), link = path.join(scope, 'link')
    await mkdir(outside); await writeFile(external, '外部正文')
    await symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
    const service = new BookImportService(userData, library)
    for (const candidate of [external, path.join(link, 'book.txt')]) {
      await expect(service.import(candidate, { allowedRoot: scope })).rejects.toMatchObject({ code: 'FILE_NOT_READABLE' })
    }
    expect(await library.list()).toEqual([])
    await expect(stat(path.join(userData, 'books'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(external, 'utf8')).toBe('外部正文')
  })

  it('解析完成后路径被替换仍拒绝提交，清理本项临时目录而不删除源文件', async () => {
    const actualImport = TxtFormatAdapter.prototype.import
    vi.spyOn(TxtFormatAdapter.prototype, 'import').mockImplementation(async function (
      this: TxtFormatAdapter, source: ImportSource, context: ImportContext,
    ) {
      const parsed = await actualImport.call(this, source, context)
      await rename(filePath, `${filePath}.moved`); await writeFile(filePath, '替换正文')
      return parsed
    })
    const service = new BookImportService(userData, library)
    await expect(service.import(filePath)).rejects.toMatchObject({ code: 'FILE_NOT_READABLE' })
    expect(await library.list()).toEqual([])
    expect(await readdir(path.join(userData, 'books'))).toEqual([])
    expect(await readFile(`${filePath}.moved`, 'utf8')).toBe('只读原始正文')
    expect(await readFile(filePath, 'utf8')).toBe('替换正文')
  })
})
