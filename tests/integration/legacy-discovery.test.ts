// @vitest-environment node
import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readFile, readdir, readlink, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  LegacyDiscoveryError,
  discoverLegacyData,
  readFileHandleBounded,
} from '../../src/main/db/legacy-discovery'
import type { Book } from '../../src/shared/models'
import { DEFAULT_FONT_SIZE, DEFAULT_READER_SETTINGS, MAX_BOOK_BYTES, calculatePercentage } from '../../src/shared/models'

const roots: string[] = []
let root: string

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'congread-legacy-discovery-'))
  roots.push(root)
})

afterEach(async () => {
  await Promise.all(roots.splice(0).map((candidate) => rm(candidate, { recursive: true, force: true })))
})

function legacyBook(content: string, overrides: Partial<Book> = {}): Book {
  const anchorOffset = overrides.progress?.anchorOffset ?? 0
  return {
    id: '11111111-1111-4111-8111-111111111111',
    title: '长夜',
    originalFileName: '长夜.txt',
    originalPath: 'Z:\\不可访问也不应读取\\长夜.txt',
    sourceEncoding: 'utf-8',
    contentHash: createHash('sha256').update(content, 'utf8').digest('hex'),
    contentLength: content.length,
    importedAt: '2026-09-01T00:00:00.000Z',
    lastReadAt: null,
    progress: { anchorOffset, percentage: calculatePercentage(anchorOffset, content.length), updatedAt: null },
    ...overrides,
  }
}

async function writeLibrary(book: Book, content: string, writeSettings = true): Promise<void> {
  const bookRoot = path.join(root, 'books', book.id)
  await mkdir(bookRoot, { recursive: true })
  await writeFile(path.join(bookRoot, 'content.txt'), content, 'utf8')
  await writeFile(path.join(root, 'library.json'), JSON.stringify({ schemaVersion: 1, books: [book] }), 'utf8')
  if (writeSettings) {
    await writeFile(path.join(root, 'settings.json'), JSON.stringify({ schemaVersion: 1, reader: { fontSize: 22 } }), 'utf8')
  }
}

async function expectReason(promise: Promise<unknown>, reason: LegacyDiscoveryError['reason']): Promise<void> {
  await expect(promise).rejects.toMatchObject({ code: 'STORAGE_FAILED', reason })
}

function sameTestPath(left: string, right: string): boolean {
  const canonical = (value: string) => {
    try { return realpathSync.native(path.resolve(value)) } catch { return path.resolve(value) }
  }
  const normalizedLeft = canonical(left)
  const normalizedRight = canonical(right)
  return process.platform === 'win32'
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight
}

describe('0.1.0 legacy 只读发现', () => {
  it('严格验证正常书库并返回深冻结 DTO，originalPath 只作为字符串', async () => {
    const content = '第一章\n山川湖海'
    const book = legacyBook(content)
    await writeLibrary(book, content)
    const result = await discoverLegacyData(root)
    expect(result).toMatchObject({
      schemaVersion: 1,
      libraryFound: true,
      settingsFound: true,
      booksDirectoryFound: true,
      settings: { fontSize: 22 },
    })
    expect(result.books).toHaveLength(1)
    expect(result.books[0]).toMatchObject({
      metadata: book,
      contentRelativePath: path.join('books', book.id, 'content.txt'),
      contentByteLength: Buffer.byteLength(content),
    })
    expect(Object.isFrozen(result)).toBe(true)
    expect(Object.isFrozen(result.books)).toBe(true)
    expect(Object.isFrozen(result.books[0])).toBe(true)
    expect(Object.isFrozen(result.books[0].metadata)).toBe(true)
    expect(Object.isFrozen(result.books[0].metadata.progress)).toBe(true)
  })

  it('允许缺失 library/books 的空书架和缺失 settings 的旧默认值，孤儿目录不导入也不删除', async () => {
    const empty = await discoverLegacyData(root)
    expect(empty).toMatchObject({ books: [], settings: { fontSize: DEFAULT_FONT_SIZE }, libraryFound: false, settingsFound: false, booksDirectoryFound: false })

    const orphan = path.join(root, 'books', 'orphan')
    await mkdir(orphan, { recursive: true })
    await writeFile(path.join(orphan, 'content.txt'), '孤儿正文', 'utf8')
    await writeFile(path.join(root, 'library.json'), JSON.stringify({ schemaVersion: 1, books: [] }), 'utf8')
    const withOrphan = await discoverLegacyData(root)
    expect(withOrphan.books).toEqual([])
    expect(await readFile(path.join(orphan, 'content.txt'), 'utf8')).toBe('孤儿正文')
  })

  it('拒绝 library、book、progress、settings 的额外字段和错误版本', async () => {
    const content = '严格字段'
    const book = legacyBook(content)
    await writeLibrary(book, content)
    const libraryPath = path.join(root, 'library.json')
    const settingsPath = path.join(root, 'settings.json')

    await writeFile(libraryPath, JSON.stringify({ schemaVersion: 1, books: [book], extra: true }), 'utf8')
    await expectReason(discoverLegacyData(root), 'INVALID_SCHEMA')
    await writeFile(libraryPath, JSON.stringify({ schemaVersion: 2, books: [book] }), 'utf8')
    await expectReason(discoverLegacyData(root), 'INVALID_SCHEMA')
    await writeFile(libraryPath, JSON.stringify({ schemaVersion: 1, books: [{ ...book, extra: true }] }), 'utf8')
    await expectReason(discoverLegacyData(root), 'INVALID_SCHEMA')
    await writeFile(libraryPath, JSON.stringify({ schemaVersion: 1, books: [{ ...book, progress: { ...book.progress, extra: true } }] }), 'utf8')
    await expectReason(discoverLegacyData(root), 'INVALID_SCHEMA')
    await writeFile(libraryPath, JSON.stringify({ schemaVersion: 1, books: [book] }), 'utf8')
    await writeFile(settingsPath, JSON.stringify({ schemaVersion: 1, reader: { fontSize: 22, extra: true } }), 'utf8')
    await expectReason(discoverLegacyData(root), 'INVALID_SCHEMA')
    await writeFile(settingsPath, JSON.stringify({ schemaVersion: 2, reader: { themeMode: 'dark' } }), 'utf8')
    await expectReason(discoverLegacyData(root), 'INVALID_SCHEMA')
    await writeFile(settingsPath, JSON.stringify({ schemaVersion: 1, reader: [] }), 'utf8')
    await expectReason(discoverLegacyData(root), 'INVALID_SCHEMA')
    await writeFile(settingsPath, JSON.stringify({ schemaVersion: 1, reader: {}, extra: false }), 'utf8')
    await expectReason(discoverLegacyData(root), 'INVALID_SCHEMA')
  })

  it('损坏 JSON 和非法 UTF-8 使用稳定错误且不泄露内容或路径', async () => {
    await writeFile(path.join(root, 'library.json'), '{bad json', 'utf8')
    let error: unknown
    try { await discoverLegacyData(root) } catch (caught) { error = caught }
    expect(error).toBeInstanceOf(LegacyDiscoveryError)
    expect(error).toMatchObject({ reason: 'INVALID_SCHEMA' })
    expect((error as Error).message).not.toContain(root)
    expect((error as Error).message).not.toContain('bad json')

    await writeFile(path.join(root, 'library.json'), Buffer.from([0xff, 0xfe]))
    await expectReason(discoverLegacyData(root), 'INVALID_SCHEMA')
  })

  it('缺失设置文件使用默认值，损坏 JSON 或非法主题仍拒绝', async () => {
    await writeFile(path.join(root, 'library.json'), JSON.stringify({ schemaVersion: 1, books: [] }), 'utf8')
    expect((await discoverLegacyData(root)).settings).toEqual(DEFAULT_READER_SETTINGS)
    await writeFile(path.join(root, 'settings.json'), '{bad settings', 'utf8')
    await expectReason(discoverLegacyData(root), 'INVALID_SCHEMA')
    await writeFile(path.join(root, 'settings.json'), JSON.stringify({ schemaVersion: 1, reader: { fontSize: 22, themeMode: 'eye-care' } }), 'utf8')
    await expectReason(discoverLegacyData(root), 'INVALID_SCHEMA')
  })

  it.each([[undefined], [35], [22.5], ['24'], [null]])('字号为 %j 时保留合法主题和排版', async (fontSize) => {
    const reader = { fontSize, themeMode: 'sepia', contentWidth: 900, lineHeight: 2.3, paragraphSpacing: -1 }
    const source = Buffer.from(JSON.stringify({ schemaVersion: 1, reader }))
    const settingsPath = path.join(root, 'settings.json')
    await writeFile(settingsPath, source)
    expect((await discoverLegacyData(root)).settings).toEqual({
      ...DEFAULT_READER_SETTINGS, themeMode: 'sepia', contentWidth: 900, lineHeight: 2.3,
    })
    expect(await readFile(settingsPath)).toEqual(source)
  })

  it('拒绝 UUID、SHA、encoding、时间、安全整数及 progress 不一致', async () => {
    const content = '一二三四五六七八九十'
    const valid = legacyBook(content)
    const variants: Book[] = [
      { ...valid, id: '../escape' },
      { ...valid, contentHash: 'A'.repeat(64) },
      { ...valid, sourceEncoding: 'utf-16' as Book['sourceEncoding'] },
      { ...valid, importedAt: 'not-a-timestamp' },
      { ...valid, contentLength: Number.MAX_SAFE_INTEGER + 1 },
      { ...valid, progress: { ...valid.progress, anchorOffset: content.length + 1 } },
      { ...valid, progress: { ...valid.progress, percentage: 42 } },
    ]
    for (const book of variants) {
      await writeFile(path.join(root, 'library.json'), JSON.stringify({ schemaVersion: 1, books: [book] }), 'utf8')
      await expectReason(discoverLegacyData(root), 'INVALID_SCHEMA')
    }
  })

  it('拒绝正文长度、摘要、CR、非 UTF-8 和非预期文件类型', async () => {
    const content = '正文内容'
    const book = legacyBook(content)
    await writeLibrary(book, content)
    const contentPath = path.join(root, 'books', book.id, 'content.txt')

    await writeFile(contentPath, '正文变更', 'utf8')
    await expectReason(discoverLegacyData(root), 'CONTENT_MISMATCH')
    await writeFile(contentPath, '正文\r\n内容', 'utf8')
    const crBook = legacyBook('正文\r\n内容')
    await writeFile(path.join(root, 'library.json'), JSON.stringify({ schemaVersion: 1, books: [crBook] }), 'utf8')
    await expectReason(discoverLegacyData(root), 'CONTENT_MISMATCH')
    await writeFile(contentPath, Buffer.from([0xff]))
    const byteBook = legacyBook('x')
    await writeFile(path.join(root, 'library.json'), JSON.stringify({ schemaVersion: 1, books: [byteBook] }), 'utf8')
    await expectReason(discoverLegacyData(root), 'INVALID_SCHEMA')
    await rm(contentPath, { force: true })
    await mkdir(contentPath)
    await expectReason(discoverLegacyData(root), 'INVALID_LAYOUT')
  })

  it('拒绝纯空白、NUL 和达到阈值的异常控制字符正文', async () => {
    for (const content of [' \n\t ', '正文\u0000内容', `${'a'.repeat(99)}\u0001`]) {
      const book = legacyBook(content)
      await writeLibrary(book, content)
      await expectReason(discoverLegacyData(root), 'CONTENT_MISMATCH')
    }
  })

  it('有界读取器最多读取 maxBytes + 1，并在超限时立即终止', async () => {
    const candidate = path.join(root, 'growing.bin')
    await writeFile(candidate, Buffer.alloc(65_537, 1))
    const handle = await open(candidate, 'r')
    try {
      await expectReason(readFileHandleBounded(handle, 65_536), 'RESOURCE_LIMIT')
    } finally {
      await handle.close()
    }
  })

  it('拒绝 books 根或书籍目录的 junction/symlink 和真实路径逃逸', async () => {
    const content = '路径测试'
    const book = legacyBook(content)
    await writeFile(path.join(root, 'library.json'), JSON.stringify({ schemaVersion: 1, books: [book] }), 'utf8')
    const external = await mkdtemp(path.join(os.tmpdir(), 'congread-legacy-external-'))
    roots.push(external)
    await writeFile(path.join(external, 'content.txt'), content, 'utf8')
    await mkdir(path.join(root, 'books'))
    await symlink(external, path.join(root, 'books', book.id), process.platform === 'win32' ? 'junction' : 'dir')
    await expectReason(discoverLegacyData(root), 'UNSAFE_PATH')

    await rm(path.join(root, 'books'), { recursive: true, force: true })
    await symlink(external, path.join(root, 'books'), process.platform === 'win32' ? 'junction' : 'dir')
    await expectReason(discoverLegacyData(root), 'UNSAFE_PATH')
  })

  it('拒绝 library.json、settings.json 和 content.txt 路径上的文件符号链接或 Windows 联接点', async () => {
    const external = await mkdtemp(path.join(os.tmpdir(), 'congread-legacy-file-links-'))
    roots.push(external)
    const externalLibrary = path.join(external, 'library.json')
    const externalSettings = path.join(external, 'settings.json')
    const externalContent = path.join(external, 'content.txt')
    await writeFile(externalLibrary, JSON.stringify({ schemaVersion: 1, books: [] }), 'utf8')
    await writeFile(externalSettings, JSON.stringify({ schemaVersion: 1, reader: { fontSize: 22 } }), 'utf8')
    await writeFile(externalContent, '链接正文', 'utf8')

    async function linkExternalFile(target: string, filename: string) {
      try { await symlink(target, filename, 'file') } catch (error) {
        if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error
        // Windows reports the reparse point to lstat before any attempt to open its target.
        await symlink(target, filename, 'junction')
      }
      expect((await lstat(filename)).isSymbolicLink()).toBe(true)
      expect(await readlink(filename)).toBe(target)
    }
    await linkExternalFile(externalLibrary, path.join(root, 'library.json'))
    await expectReason(discoverLegacyData(root), 'UNSAFE_PATH')
    await rm(path.join(root, 'library.json'), { force: true })

    await writeFile(path.join(root, 'library.json'), JSON.stringify({ schemaVersion: 1, books: [] }), 'utf8')
    await linkExternalFile(externalSettings, path.join(root, 'settings.json'))
    await expectReason(discoverLegacyData(root), 'UNSAFE_PATH')
    await rm(path.join(root, 'settings.json'), { force: true })

    const content = '链接正文'
    const book = legacyBook(content)
    await mkdir(path.join(root, 'books', book.id), { recursive: true })
    await writeFile(path.join(root, 'library.json'), JSON.stringify({ schemaVersion: 1, books: [book] }), 'utf8')
    await linkExternalFile(externalContent, path.join(root, 'books', book.id, 'content.txt'))
    await expectReason(discoverLegacyData(root), 'UNSAFE_PATH')
  })

  it.each(['library', 'settings', 'content'] as const)(
    '读取 %s 后路径被替换为其他 inode 时稳定拒绝',
    async (target) => {
      const content = '读取过程中替换路径'
      const book = legacyBook(content)
      if (target === 'content') {
        await writeLibrary(book, content)
      } else {
        await writeFile(path.join(root, 'library.json'), JSON.stringify({ schemaVersion: 1, books: [] }), 'utf8')
        await writeFile(path.join(root, 'settings.json'), JSON.stringify({ schemaVersion: 1, reader: { fontSize: 22 } }), 'utf8')
      }
      const targetPath = target === 'library'
        ? path.join(root, 'library.json')
        : target === 'settings'
          ? path.join(root, 'settings.json')
          : path.join(root, 'books', book.id, 'content.txt')
      let replaced = false

      await expectReason(discoverLegacyData(root, {
        afterBoundedRead: async (resolvedPath) => {
          if (replaced || !sameTestPath(resolvedPath, targetPath)) return
          replaced = true
          const originalBytes = await readFile(resolvedPath)
          await rename(resolvedPath, `${resolvedPath}.opened`)
          await writeFile(resolvedPath, originalBytes)
        },
      }), 'UNSAFE_PATH')
      expect(replaced).toBe(true)
    },
  )

  it('发现过程不修改 JSON/正文、mtime，也不创建 SQLite、临时或标记文件', async () => {
    const content = '只读验证\n第二行'
    const book = legacyBook(content)
    await writeLibrary(book, content)
    const paths = [
      path.join(root, 'library.json'),
      path.join(root, 'settings.json'),
      path.join(root, 'books', book.id, 'content.txt'),
    ]
    const before = await Promise.all(paths.map(async (candidate) => ({ bytes: await readFile(candidate), stats: await stat(candidate) })))
    const rootEntries = await readdir(root)
    await discoverLegacyData(root)
    const after = await Promise.all(paths.map(async (candidate) => ({ bytes: await readFile(candidate), stats: await stat(candidate) })))
    expect(after.map(({ bytes }) => bytes)).toEqual(before.map(({ bytes }) => bytes))
    expect(after.map(({ stats }) => stats.mtimeMs)).toEqual(before.map(({ stats }) => stats.mtimeMs))
    expect(await readdir(root)).toEqual(rootEntries)
    expect(rootEntries.some((name) => /sqlite|temp|marker/i.test(name))).toBe(false)
  })

  it('接受超过旧源文件 20 MiB、但符合 UTF-16 长度派生上界的 UTF-8 内部正文', async () => {
    const content = '界'.repeat(Math.floor(MAX_BOOK_BYTES / 3) + 1)
    expect(Buffer.byteLength(content, 'utf8')).toBeGreaterThan(MAX_BOOK_BYTES)
    const book = legacyBook(content)
    await writeLibrary(book, content, false)
    const result = await discoverLegacyData(root)
    expect(result.books[0].contentByteLength).toBe(Buffer.byteLength(content, 'utf8'))
    expect(result.books[0].metadata.contentLength).toBe(content.length)
  }, 30_000)
})
