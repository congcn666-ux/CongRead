// @vitest-environment node
import * as files from 'node:fs/promises'
import type { BigIntStats, Stats } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MAX_BOOK_BYTES, MAX_CANONICAL_TEXT_BYTES } from '../../src/shared/models'
import { openCanonicalTextSource, openImportSource, type ImportSourceOptions, type OpenedImportSource } from '../../src/main/services/import/source'
import { toImportFailure } from '../../src/main/services/import/errors'

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, lstat: vi.fn(actual.lstat), realpath: vi.fn(actual.realpath), open: vi.fn(actual.open) }
})
const actualFiles = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')

let root: string, scope: string, filePath: string
const sources: OpenedImportSource[] = []
beforeEach(async () => {
  vi.mocked(files.lstat).mockReset().mockImplementation(actualFiles.lstat)
  vi.mocked(files.realpath).mockReset().mockImplementation(actualFiles.realpath)
  vi.mocked(files.open).mockReset().mockImplementation(actualFiles.open)
  root = await files.mkdtemp(path.join(os.tmpdir(), 'congread-import-source-'))
  scope = path.join(root, 'scope'); filePath = path.join(scope, '样书.TXT')
  await files.mkdir(scope); await files.writeFile(filePath, '自建正文')
})
afterEach(async () => {
  vi.restoreAllMocks()
  for (const source of sources.splice(0)) await source.close()
  await files.rm(root, { recursive: true, force: true })
})
async function acquire(candidate = filePath, options: ImportSourceOptions = {}) {
  const source = await openImportSource(candidate, options); sources.push(source); return source
}
async function read(source: OpenedImportSource, signal = new AbortController().signal) {
  const chunks: Buffer[] = []
  for await (const chunk of source.readChunks(signal)) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks)
}

describe('导入源真实路径与只读句柄', () => {
  it('原文件仍限 20 MiB，受限规范副本可读扩张文件但拒绝超过 80 MiB', async () => {
    await files.writeFile(filePath, Buffer.alloc(MAX_BOOK_BYTES + 1, 0x61))
    await expect(openImportSource(filePath)).rejects.toMatchObject({ code: 'CONTENT_TOO_LARGE' })
    const canonical = await openCanonicalTextSource(filePath, scope); sources.push(canonical)
    expect(canonical.byteLength).toBe(MAX_BOOK_BYTES + 1)
    let count = 0
    for await (const bytes of canonical.readChunks(new AbortController().signal)) count += bytes.length
    expect(count).toBe(MAX_BOOK_BYTES + 1)
    await files.truncate(filePath, MAX_CANONICAL_TEXT_BYTES + 1)
    await expect(openCanonicalTextSource(filePath, scope)).rejects.toMatchObject({ code: 'CONTENT_TOO_LARGE' })
  }, 20000)

  it('规范化绝对路径，文件头有界，分块读取与源字节一致且不修改源数据', async () => {
    const bytes = Buffer.from('原始文本。'.repeat(30000))
    await files.writeFile(filePath, bytes)
    const before = await files.stat(filePath)
    const candidate = `${scope}${path.sep}unused${path.sep}..${path.sep}样书.TXT`
    const source = await acquire(candidate, { allowedRoot: scope })
    expect(source.filePath).toBe(await actualFiles.realpath(filePath)); expect(source.fileName).toBe('样书.TXT')
    expect(source.format).toBe('txt'); expect(source.byteLength).toBe(bytes.byteLength)
    expect(source.header).toEqual(bytes.subarray(0, 4096)); expect(Object.isFrozen(source)).toBe(true)
    expect((await read(source)).equals(bytes)).toBe(true)
    await source.assertUnchanged(); await source.close(); await source.close()
    expect((await files.readFile(filePath)).equals(bytes)).toBe(true)
    expect((await files.stat(filePath)).mtimeMs).toBe(before.mtimeMs)
    await expect(read(source)).rejects.toMatchObject({ code: 'FILE_NOT_READABLE' })
  })

  it('拒绝相对路径、协议、NUL、超长或过深路径及不支持格式，不解析其他格式', async () => {
    for (const candidate of ['relative.txt', 'https://example.invalid/book.txt', 'file:///book.txt',
      `${filePath}\0`, path.join(root, 'a'.repeat(32768) + '.txt')]) {
      await expect(openImportSource(candidate)).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    }
    await expect(openImportSource(path.join(root, ...Array<string>(130).fill('a'), 'book.txt')))
      .rejects.toMatchObject({ code: 'PATH_NOT_ALLOWED' })
    for (const name of ['book.exe', 'book.txt.exe', 'book.epub', 'book.pdf']) {
      await expect(openImportSource(path.join(scope, name))).rejects.toMatchObject({ code: 'UNSUPPORTED_FORMAT' })
    }
    await expect(openImportSource(filePath, { formats: ['mobi' as never] })).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    if (process.platform === 'win32') {
      for (const candidate of [`\\\\?\\${filePath}`, `${filePath}:stream.txt`, '\\root-relative.txt']) {
        await expect(openImportSource(candidate)).rejects.toMatchObject({ code: 'PATH_NOT_ALLOWED' })
      }
    }
  })

  it('目录范围按路径组件判断，拒绝父目录、相似前缀与根目录以外的文件', async () => {
    const sibling = `${scope}-other`; await files.mkdir(sibling)
    for (const candidate of [path.join(scope, '..', 'outside.txt'), path.join(sibling, 'book.txt')]) {
      await files.writeFile(candidate, '外部内容')
      await expect(openImportSource(candidate, { allowedRoot: scope })).rejects.toMatchObject({ code: 'PATH_NOT_ALLOWED' })
    }
    await expect(openImportSource(filePath, { allowedRoot: path.join(scope, 'child') }))
      .rejects.toMatchObject({ code: 'PATH_NOT_ALLOWED' })
  })

  it('真实 junction/目录链接不能越界，链接作为导入根也被拒绝', async () => {
    const outside = path.join(root, 'outside'), link = path.join(scope, 'link')
    await files.mkdir(outside); await files.writeFile(path.join(outside, 'book.txt'), '外部正文')
    await files.symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
    for (const allowedRoot of [scope, link]) {
      await expect(openImportSource(path.join(link, 'book.txt'), { allowedRoot }))
        .rejects.toMatchObject({ code: 'PATH_NOT_ALLOWED' })
    }
    expect(await files.readFile(path.join(outside, 'book.txt'), 'utf8')).toBe('外部正文')
  })

  it.runIf(process.platform === 'win32')('Windows 8.3 短路径可以导入，且仍落在允许目录内', async () => {
    const { execFileSync } = await import('node:child_process')
    const script = path.join(root, 'short-path.cmd')
    await files.writeFile(script, `@echo off\r\nfor %%I in ("${filePath}") do @echo %%~sI\r\n`)
    const shortFile = execFileSync('cmd.exe', ['/d', '/c', script], { encoding: 'utf8', windowsHide: true }).trim()
    await files.writeFile(script, `@echo off\r\nfor %%I in ("${scope}") do @echo %%~sI\r\n`)
    const shortScope = execFileSync('cmd.exe', ['/d', '/c', script], { encoding: 'utf8', windowsHide: true }).trim()
    if (shortFile.toLowerCase() === (await actualFiles.realpath(shortFile)).toLowerCase()) return
    const source = await acquire(shortFile, { allowedRoot: shortScope })
    expect(source.filePath).toBe(await actualFiles.realpath(filePath))
    expect(await read(source)).toEqual(Buffer.from('自建正文'))
  })

  it('真实自循环链接立即拒绝，不递归解析或挂起', async () => {
    const loop = path.join(scope, 'loop')
    await files.symlink(loop, loop, process.platform === 'win32' ? 'junction' : 'dir')
    await expect(openImportSource(path.join(loop, 'book.txt'), { allowedRoot: scope }))
      .rejects.toMatchObject({ code: 'PATH_NOT_ALLOWED' })
  })

  it('文件链接的 lstat 与系统 ELOOP 故障均安全拒绝，无需平台创建文件链接权限', async () => {
    const original = actualFiles.lstat, stats = await original(filePath)
    const linkStats = Object.assign(Object.create(stats) as typeof stats, { isSymbolicLink: () => true })
    vi.mocked(files.lstat).mockImplementation(async (candidate) =>
      String(candidate) === filePath ? linkStats : original(candidate))
    await expect(openImportSource(filePath)).rejects.toMatchObject({ code: 'PATH_NOT_ALLOWED' })
    vi.mocked(files.lstat).mockImplementation(actualFiles.lstat)
    vi.mocked(files.realpath).mockRejectedValueOnce(Object.assign(new Error('private source'), { code: 'ELOOP' }))
    await expect(openImportSource(filePath)).rejects.toMatchObject({ code: 'PATH_NOT_ALLOWED' })
    expect(files.realpath).toHaveBeenCalled()
  })

  it('拒绝目录、空文件和真实超限文件，缺失文件使用稳定错误', async () => {
    const directory = path.join(scope, 'directory.txt'); await files.mkdir(directory)
    await expect(openImportSource(directory)).rejects.toMatchObject({ code: 'FILE_NOT_READABLE' })
    await files.writeFile(filePath, '')
    await expect(openImportSource(filePath)).rejects.toMatchObject({ code: 'EMPTY_FILE' })
    const handle = await files.open(filePath, 'w')
    await handle.truncate(MAX_BOOK_BYTES + 1); await handle.close()
    await expect(openImportSource(filePath)).rejects.toMatchObject({ code: 'CONTENT_TOO_LARGE' })
    await expect(openImportSource(path.join(scope, 'missing.txt'))).rejects.toMatchObject({ code: 'FILE_NOT_FOUND' })
  })

  it('打开期间路径换成另一 inode 时在读文件头前拒绝并关闭句柄', async () => {
    const actualOpen = actualFiles.open
    let opened: Awaited<ReturnType<typeof files.open>> | undefined
    vi.mocked(files.open).mockImplementation(async (candidate, flags, mode) => {
      const handle = await actualOpen(candidate, flags, mode); opened = handle
      await files.rename(filePath, `${filePath}.moved`)
      await files.writeFile(filePath, '替换正文')
      return handle
    })
    await expect(openImportSource(filePath)).rejects.toMatchObject({ code: 'PATH_NOT_ALLOWED' })
    expect(opened).toBeDefined()
    await expect(opened!.stat()).rejects.toMatchObject({ code: 'EBADF' })
    expect(await files.readFile(`${filePath}.moved`, 'utf8')).toBe('自建正文')
  })

  it('短读取仍填满有界文件头，不把合法前缀误当完整探测输入', async () => {
    const shortRead = vi.fn()
    vi.mocked(files.open).mockImplementation(async (candidate, flags, mode) => {
      const handle = await actualFiles.open(candidate, flags, mode), actualRead = handle.read.bind(handle)
      handle.read = (async (buffer: Buffer, offset: number, length: number, position: number) => {
        shortRead()
        return actualRead(buffer, offset, Math.min(length, 2), position)
      }) as typeof handle.read
      return handle
    })
    const source = await acquire()
    expect(source.header).toEqual(await files.readFile(filePath))
    expect(shortRead.mock.calls.length).toBeGreaterThan(1)
  })

  it('异常对象的 code getter 抛错也不能泄露内容或破坏稳定错误转换', async () => {
    const poisoned = Object.defineProperty(new Error('C:/private/source.txt 正文'), 'code', {
      get() { throw new Error('private details') },
    })
    vi.mocked(files.lstat).mockRejectedValueOnce(poisoned)
    let caught: unknown
    try { await openImportSource(filePath) } catch (error) { caught = error }
    expect(caught).toMatchObject({ code: 'FILE_NOT_READABLE' })
    expect(JSON.stringify(toImportFailure(caught))).not.toMatch(/private|source\.txt|正文/u)
  })

  it('读取途中替换路径不会读入新文件，最终身份检查拒绝该项', async () => {
    const bytes = Buffer.from('原始正文。'.repeat(30000)); await files.writeFile(filePath, bytes)
    const source = await acquire(), chunks: Buffer[] = []
    let replaced = false, caught: unknown
    try {
      for await (const chunk of source.readChunks(new AbortController().signal)) {
        chunks.push(Buffer.from(chunk))
        if (!replaced) {
          replaced = true; await files.rename(filePath, `${filePath}.moved`)
          await files.writeFile(filePath, '替换文件中的私密内容')
        }
      }
    } catch (error) { caught = error }
    expect(replaced).toBe(true); expect(caught).toMatchObject({ code: 'PATH_NOT_ALLOWED' })
    expect(Buffer.concat(chunks)).toEqual(bytes)
    expect(JSON.stringify(toImportFailure(caught))).not.toMatch(/私密内容|moved|样书/u)
  })

  it.each(['shrink', 'grow', 'rewrite'] as const)('源文件 %s 后不能复用旧身份', async (change) => {
    const source = await acquire()
    if (change === 'shrink') await files.truncate(filePath, 1)
    else if (change === 'grow') await files.appendFile(filePath, '增加')
    else await files.writeFile(filePath, Buffer.from('别的正文'))
    await expect(read(source)).rejects.toMatchObject({ code: 'PATH_NOT_ALLOWED' })
    await expect(source.assertUnchanged()).rejects.toMatchObject({ code: 'PATH_NOT_ALLOWED' })
  })

  it('相同大小和完全相同时间戳的尾部改写也不能复用旧正文摘要', async () => {
    const original = Buffer.from('x'.repeat(9000) + '原始尾部')
    await files.writeFile(filePath, original)
    const pinned = await actualFiles.lstat(filePath, { bigint: true }), numeric = await actualFiles.lstat(filePath)
    const fixed = <T extends BigIntStats | Stats>(stats: T): T => Object.assign(Object.create(stats) as T,
      typeof stats.size === 'bigint' ? { mtimeMs: pinned.mtimeMs, ctimeMs: pinned.ctimeMs, mtimeNs: pinned.mtimeNs, ctimeNs: pinned.ctimeNs }
        : { mtimeMs: numeric.mtimeMs, ctimeMs: numeric.ctimeMs })
    vi.mocked(files.lstat).mockImplementation(async (candidate, options) => {
      const stats = await actualFiles.lstat(candidate, options)
      return String(candidate) === filePath ? fixed(stats) : stats
    })
    vi.mocked(files.open).mockImplementation(async (candidate, flags, mode) => {
      const handle = await actualFiles.open(candidate, flags, mode)
      if (String(candidate) === filePath) {
        const stat = handle.stat.bind(handle)
        vi.spyOn(handle, 'stat').mockImplementation(async (options) => {
          const stats = await stat(options)
          return fixed(stats)
        })
      }
      return handle
    })
    const source = await acquire()
    await files.writeFile(filePath, Buffer.from('x'.repeat(9000) + '改写尾部'))
    expect((await files.readFile(filePath)).subarray(0, 4096)).toEqual(source.header)
    await expect(read(source)).rejects.toMatchObject({ code: 'PATH_NOT_ALLOWED' })
    await expect(source.assertUnchanged()).rejects.toMatchObject({ code: 'PATH_NOT_ALLOWED' })
  })

  it('分块读取可取消，固定错误不含 Abort reason，关闭幂等', async () => {
    await files.writeFile(filePath, '长正文。'.repeat(30000))
    const source = await acquire(), controller = new AbortController(), iterator = source.readChunks(controller.signal)[Symbol.asyncIterator]()
    expect((await iterator.next()).done).toBe(false)
    controller.abort(new Error('C:/private/source.txt secret-body'))
    let caught: unknown
    try { await iterator.next() } catch (error) { caught = error }
    expect(caught).toMatchObject({ code: 'CANCELLED' })
    expect(JSON.stringify(toImportFailure(caught))).not.toMatch(/private|secret-body/u)
    await source.close(); await source.close()
  })
})
