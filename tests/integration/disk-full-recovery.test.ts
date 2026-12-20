// @vitest-environment node
import * as files from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseConnection } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { writeJsonAtomically } from '../../src/main/services/atomic-json'
import { BookImportService } from '../../src/main/services/book-import-service'
import { writeExport } from '../../src/main/services/export/write'

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, open: vi.fn(actual.open) }
})
const actualFiles = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')

let root: string
let userData: string
let connection: DatabaseConnection | undefined

beforeEach(async () => {
  root = await files.mkdtemp(path.join(os.tmpdir(), 'congread-disk-full-'))
  userData = path.join(root, 'data')
  await files.mkdir(userData, { recursive: true })
  vi.mocked(files.open).mockReset().mockImplementation(actualFiles.open)
})

afterEach(async () => {
  vi.restoreAllMocks()
  connection?.close()
  connection = undefined
  await files.rm(root, { recursive: true, force: true })
})

function enospcError(): NodeJS.ErrnoException {
  return Object.assign(new Error('ENOSPC: no space left on device, write C:\\secret\\path'), { code: 'ENOSPC' })
}

describe('Q04-01 磁盘写满注入与原数据/临时文件保护', () => {
  it('SQLite 真实 SQLITE_FULL 写满时回滚业务事务，保留既有书籍/进度/批注且恢复空间后可继续写入', async () => {
    connection = new DatabaseConnection(path.join(userData, 'congread.sqlite')).open()
    const ctx = createSqliteRepositoryContext(connection)
    const service = new BookImportService(userData, ctx.library)

    const sourceA = path.join(root, '原书A.txt')
    const sourceB = path.join(root, '原书B.txt')
    await files.writeFile(sourceA, '第一章 潮起\n海风穿过港口。', 'utf8')
    await files.writeFile(sourceB, '第一章 潮落\n灯塔在远方闪光。', 'utf8')

    const bookA = await service.import(sourceA)
    await ctx.library.updateProgress(bookA.id, 6)
    const noteA = await ctx.annotations.create(userData, {
      bookId: bookA.id,
      contentHash: bookA.contentHash,
      kind: 'note',
      start: { schemaVersion: 1, format: 'txt', offset: 0 },
      end: { schemaVersion: 1, format: 'txt', offset: 3 },
      quote: '第一章',
      note: '原笔记',
    }, () => undefined)

    // Freeze SQLite database growth to force genuine SQLITE_FULL (errcode 13).
    const pages = (connection.database.prepare('PRAGMA page_count').get() as { page_count: number }).page_count
    connection.database.exec(`PRAGMA max_page_count = ${pages}`)

    let caught: unknown
    try {
      for (let i = 0; i < 400; i++) {
        await ctx.annotations.create(userData, {
          bookId: bookA.id,
          contentHash: bookA.contentHash,
          kind: 'note',
          start: { schemaVersion: 1, format: 'txt', offset: 0 },
          end: { schemaVersion: 1, format: 'txt', offset: 3 },
          quote: '第一章',
          note: `扩容批注-${i}-` + '满'.repeat(200),
        }, () => undefined)
      }
    } catch (error) {
      caught = error
    }
    expect(caught).toMatchObject({ code: 'STORAGE_FAILED', reason: 'FULL' })

    // Existing data remains readable and database passes integrity/FK checks.
    const storedBooks = await ctx.library.list()
    expect(storedBooks).toHaveLength(1)
    expect(storedBooks[0]!.id).toBe(bookA.id)
    expect(storedBooks[0]!.progress.anchorOffset).toBe(6)
    expect(connection.database.prepare('SELECT id, note FROM annotations WHERE id = ?').get(noteA.id))
      .toEqual({ id: noteA.id, note: '原笔记' })
    expect(connection.database.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
    expect(connection.database.prepare('PRAGMA foreign_key_check').all()).toEqual([])

    // Once disk space is available again, normal imports succeed cleanly.
    connection.database.exec('PRAGMA max_page_count = 1073741823')
    const bookB = await service.import(sourceB)
    expect((await ctx.library.list()).map((b) => b.id).sort()).toEqual([bookA.id, bookB.id].sort())
    expect(await files.readFile(sourceA, 'utf8')).toBe('第一章 潮起\n海风穿过港口。')
    expect(await files.readFile(sourceB, 'utf8')).toBe('第一章 潮落\n灯塔在远方闪光。')
  })

  it('导入写盘中途抛 ENOSPC 时不破坏原书库与原文件，且清理全部 .tmp 临时目录', async () => {
    connection = new DatabaseConnection(path.join(userData, 'congread.sqlite')).open()
    const ctx = createSqliteRepositoryContext(connection)
    const service = new BookImportService(userData, ctx.library)

    const existingSource = path.join(root, '既有书.txt')
    const failingSource = path.join(root, '待导入书.txt')
    await files.writeFile(existingSource, '既有正文内容', 'utf8')
    await files.writeFile(failingSource, '待导入的新书正文', 'utf8')
    const existingBook = await service.import(existingSource)

    vi.mocked(files.open).mockImplementation(async (targetPath, flags, mode) => {
      const handle = await actualFiles.open(targetPath, flags, mode)
      if (String(targetPath).includes('.tmp') && String(targetPath).endsWith('content.txt')) {
        vi.spyOn(handle, 'write').mockRejectedValueOnce(enospcError())
        vi.spyOn(handle, 'writeFile').mockRejectedValueOnce(enospcError())
      }
      return handle
    })

    await expect(service.import(failingSource)).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    expect((await ctx.library.list()).map((b) => b.id)).toEqual([existingBook.id])
    expect(await files.readdir(path.join(userData, 'books'))).toEqual([existingBook.id])
    expect(await files.readFile(existingSource, 'utf8')).toBe('既有正文内容')
    expect(await files.readFile(failingSource, 'utf8')).toBe('待导入的新书正文')
  })

  it('原子 JSON 与导出/备份写盘遇 ENOSPC 保留原文件字节并清理全部临时文件', async () => {
    const jsonDir = path.join(root, 'json-target')
    const exportDir = path.join(root, 'export-target')
    await files.mkdir(jsonDir, { recursive: true })
    await files.mkdir(exportDir, { recursive: true })

    const jsonFile = path.join(jsonDir, 'state.json')
    const exportFile = path.join(exportDir, 'notes.md')
    await files.writeFile(jsonFile, '{"version":1,"kept":true}\n', 'utf8')
    await files.writeFile(exportFile, '# 原始导出内容\n', 'utf8')

    vi.mocked(files.open).mockImplementation(async (targetPath, flags, mode) => {
      const handle = await actualFiles.open(targetPath, flags, mode)
      if (String(targetPath).endsWith('.tmp')) {
        vi.spyOn(handle, 'sync').mockRejectedValueOnce(enospcError())
      }
      return handle
    })

    await expect(writeJsonAtomically(jsonFile, { version: 2, kept: false })).rejects.toMatchObject({ code: 'ENOSPC' })
    expect(await files.readFile(jsonFile, 'utf8')).toBe('{"version":1,"kept":true}\n')
    expect(await files.readdir(jsonDir)).toEqual(['state.json'])

    await expect(writeExport(userData, exportFile, '# 覆盖内容\n', () => undefined)).rejects.toMatchObject({ code: 'ENOSPC' })
    expect(await files.readFile(exportFile, 'utf8')).toBe('# 原始导出内容\n')
    expect(await files.readdir(exportDir)).toEqual(['notes.md'])
  })
})
