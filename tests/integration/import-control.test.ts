// @vitest-environment node
import * as files from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { parseImportIntent, readImportControl } from '../../src/main/services/import/control'
import type { Book } from '../../src/shared/models'
import { MAX_CANONICAL_TEXT_UNITS } from '../../src/shared/models'

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, open: vi.fn(actual.open) }
})
const actualFiles = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
const id = '11111111-1111-4111-8111-111111111111'
const book: Book = { id, title: '恢复', originalFileName: '恢复.txt', originalPath: path.resolve('source.txt'),
  sourceEncoding: 'utf-8', contentHash: 'a'.repeat(64), contentLength: 2,
  importedAt: '2026-10-11T00:00:00.000Z', lastReadAt: null, progress: { anchorOffset: 0, percentage: 0, updatedAt: null } }
let root: string, filename: string
beforeEach(async () => {
  root = await files.mkdtemp(path.join(os.tmpdir(), 'congread-control-')); filename = path.join(root, 'control.json')
  vi.mocked(files.open).mockReset().mockImplementation(actualFiles.open)
})
afterEach(async () => { vi.restoreAllMocks(); await files.rm(root, { recursive: true, force: true }) })

it('严格意图解析只接受本项初始记录，保留原始字段', () => {
  expect(parseImportIntent({ schemaVersion: 1, book }, id)).toEqual(book)
  expect(parseImportIntent({ schemaVersion: 1, book: { ...book, contentLength: 20 * 1024 * 1024 + 1 } }, id).contentLength)
    .toBe(20 * 1024 * 1024 + 1)
  expect(parseImportIntent({ schemaVersion: 1, book: { ...book, contentLength: MAX_CANONICAL_TEXT_UNITS } }, id).contentLength)
    .toBe(MAX_CANONICAL_TEXT_UNITS)
  expect(() => parseImportIntent({ schemaVersion: 2, book }, id)).toThrow()
  expect(() => parseImportIntent({ schemaVersion: 1, book, extra: true }, id)).toThrow()
})
it.each([
  { id: 'foreign' }, { title: ' ' }, { title: 'x'.repeat(1001) }, { originalFileName: '' },
  { originalPath: 'x'.repeat(32768) }, { sourceEncoding: 'utf-16' }, { contentHash: 'A'.repeat(64) },
  { contentLength: 0 }, { contentLength: 0.5 }, { contentLength: MAX_CANONICAL_TEXT_UNITS + 1 },
  { importedAt: '2026-10-11' }, { lastReadAt: '2026-10-11T00:00:00.000Z' },
  { progress: { anchorOffset: 1, percentage: 0, updatedAt: null } },
  { progress: { anchorOffset: 0, percentage: 0, updatedAt: null, extra: true } }, { extra: true },
])('意图字段损坏时拒绝恢复：%j', (change) => {
  expect(() => parseImportIntent({ schemaVersion: 1, book: { ...book, ...change } }, id)).toThrow()
})
it('不存在的控制文件返回空，不创建文件', async () => {
  expect(await readImportControl(filename, 1024)).toBeNull()
  expect(files.open).not.toHaveBeenCalled()
})
it.each([0, 1025])('控制文件大小 %i 在打开句柄/分配正文前拒绝', async (size) => {
  await files.writeFile(filename, ' '.repeat(size))
  await expect(readImportControl(filename, 1024)).rejects.toMatchObject({ code: 'INVALID_CONTENT' })
  expect(files.open).not.toHaveBeenCalled()
})
it.each([Buffer.from('{'), Buffer.from([0xff])])('拒绝损坏 JSON/UTF-8，始终关闭只读句柄', async (bytes) => {
  await files.writeFile(filename, bytes)
  const handle = await actualFiles.open(filename, 'r'), close = vi.spyOn(handle, 'close')
  vi.mocked(files.open).mockResolvedValueOnce(handle)
  await expect(readImportControl(filename, 1024)).rejects.toMatchObject({ code: 'INVALID_CONTENT' })
  expect(close).toHaveBeenCalledOnce()
})
it('短读取循环补齐控制文件，读取与 EOF 校验均有界', async () => {
  await files.writeFile(filename, JSON.stringify({ schemaVersion: 1, text: '短读' }))
  const handle = await actualFiles.open(filename, 'r'), read = handle.read.bind(handle), close = vi.spyOn(handle, 'close')
  // This control reader uses the positional Buffer overload only.
  handle.read = (async (buffer: Buffer, offset: number, length: number, position: number) =>
    read(buffer, offset, Math.min(length, 3), position)) as typeof handle.read
  vi.mocked(files.open).mockResolvedValueOnce(handle)
  expect((await readImportControl(filename, 1024))?.value).toEqual({ schemaVersion: 1, text: '短读' })
  expect(close).toHaveBeenCalledOnce()
})
it('读取期间等长重写控制文件也拒绝，不能只比较大小', async () => {
  await files.writeFile(filename, '{"value":1}')
  const handle = await actualFiles.open(filename, 'r'), read = handle.read.bind(handle), close = vi.spyOn(handle, 'close')
  let rewritten = false
  handle.read = (async (buffer: Buffer, offset: number, length: number, position: number) => {
    if (!rewritten) {
      rewritten = true
      await files.writeFile(filename, '{"value":2}')
      await files.utimes(filename, new Date(), new Date('2020-01-01T00:00:00Z'))
    }
    return read(buffer, offset, length, position)
  }) as typeof handle.read
  vi.mocked(files.open).mockResolvedValueOnce(handle)
  await expect(readImportControl(filename, 1024)).rejects.toMatchObject({ code: 'PATH_NOT_ALLOWED' })
  expect(close).toHaveBeenCalledOnce()
})
