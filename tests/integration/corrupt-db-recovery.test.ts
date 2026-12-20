// @vitest-environment node
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DatabaseConnection } from '../../src/main/db/connection'
import { prepareApplicationStorage } from '../../src/main/db/storage-startup'
import { BookImportService } from '../../src/main/services/book-import-service'
import { saveBackup } from '../../src/main/services/backup/save'
import { prepareRestoreCandidate } from '../../src/main/services/backup/candidate'
import { recoverCorruptDatabaseFromBackup } from '../../src/main/services/backup/recover-corrupt'
import { verifyBackupArchive } from '../../src/main/services/backup/verify-archive'
import { fixtureZip } from '../fixtures/epub/zip'

const dirs: string[] = []
afterEach(async () => {
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true })
})

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')

async function createProfileBackup(profile: string, target: string) {
  const conn = new DatabaseConnection(path.join(profile, 'congread.sqlite')).open()
  try {
    await saveBackup({ connection: conn, userDataPath: profile, appVersion: '0.5.0' }, target, () => undefined)
  } finally {
    conn.close()
  }
}

describe('Q04-03 损坏数据库副本保护原件与可重试恢复', () => {
  it('备份归档内 database.sqlite 物理损坏（即使重算摘要自洽）时拒绝导入，且不修改原归档和线上书库', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'congread-corrupt-backup-'))
    dirs.push(root)
    const profile = path.join(root, 'profile')
    const sourceBook = path.join(root, '灯塔原书.txt')
    const bookText = '第一章 灯塔\n海面升起薄雾。'
    await writeFile(sourceBook, bookText, 'utf8')

    let bookId = ''
    {
      const storage = await prepareApplicationStorage(profile)
      expect(storage.backend).toBe('sqlite')
      const ctx = storage.repositories!
      const service = new BookImportService(profile, ctx.library)
      const book = await service.import(sourceBook)
      bookId = book.id
      await ctx.library.updateProgress(book.id, 6)
      storage.close()
    }

    const validArchive = path.join(root, 'valid.congread-backup')
    await createProfileBackup(profile, validArchive)

    // Repack the archive with a physically corrupted database.sqlite AND recomputed manifest/checksums.
    const verified = await verifyBackupArchive(validArchive)
    const entries: Array<readonly [string, Buffer]> = []
    let corruptDbBytes = Buffer.alloc(0)
    try {
      for (const entry of verified.manifest.entries) {
        const bytes = await readFile(path.join(verified.root, entry.path))
        if (entry.path === 'database.sqlite') {
          corruptDbBytes = Buffer.from(bytes)
          corruptDbBytes.fill(0x58, 0, Math.min(256, corruptDbBytes.length))
          entries.push([entry.path, corruptDbBytes])
        } else {
          entries.push([entry.path, bytes])
        }
      }
      const checksums = {
        ...verified.checksums,
        files: { ...verified.checksums.files, 'database.sqlite': sha256(corruptDbBytes) },
      }
      const manifest = {
        ...verified.manifest,
        entries: verified.manifest.entries.map((entry) =>
          entry.path === 'database.sqlite' ? { ...entry, byteLength: corruptDbBytes.length } : entry),
      }
      entries.push(['manifest.json', Buffer.from(JSON.stringify(manifest))])
      entries.push(['checksums.json', Buffer.from(JSON.stringify(checksums))])
    } finally {
      await verified.cleanup()
    }

    const corruptArchive = path.join(root, 'corrupt-db.congread-backup')
    await writeFile(corruptArchive, fixtureZip(entries))
    const corruptArchiveBytes = await readFile(corruptArchive)
    const tempParent = path.join(root, 'candidate-parent')

    await expect(prepareRestoreCandidate(corruptArchive, undefined, tempParent)).rejects.toThrow()
    expect(await readFile(corruptArchive)).toEqual(corruptArchiveBytes)
    expect(await readFile(sourceBook, 'utf8')).toBe(bookText)
    expect(existsSync(tempParent) ? await readdir(tempParent) : []).toEqual([])

    const reopened = await prepareApplicationStorage(profile)
    try {
      expect(reopened.backend).toBe('sqlite')
      expect((await reopened.repositories!.library.list())[0]!.id).toBe(bookId)
    } finally {
      reopened.close()
    }
  })

  it('线上主库 congread.sqlite 损坏时保护原件与损坏副本，无效备份不破坏现场，有效备份可隔离并恢复全部数据', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'congread-corrupt-live-'))
    dirs.push(root)
    const profile = path.join(root, 'profile')
    const sourceBook = path.join(root, '海港手记.txt')
    const bookText = '第一章 港口\n清晨的钟声传过石堤。'
    await writeFile(sourceBook, bookText, 'utf8')

    let bookId = ''
    const validBackup = path.join(root, 'good.congread-backup')
    {
      const storage = await prepareApplicationStorage(profile)
      expect(storage.backend).toBe('sqlite')
      await storage.markStable()
      const ctx = storage.repositories!
      const service = new BookImportService(profile, ctx.library)
      const book = await service.import(sourceBook)
      bookId = book.id
      await ctx.library.updateProgress(book.id, 7)
      await ctx.annotations.create(profile, {
        bookId: book.id,
        contentHash: book.contentHash,
        kind: 'note',
        start: { schemaVersion: 1, format: 'txt', offset: 0 },
        end: { schemaVersion: 1, format: 'txt', offset: 5 },
        quote: '第一章 港',
        note: '损坏前笔记',
      }, () => undefined)
      storage.close()
      await createProfileBackup(profile, validBackup)
    }

    // Corrupt live congread.sqlite header while leaving books/<id> and original source file untouched.
    const liveDbPath = path.join(profile, 'congread.sqlite')
    const internalBookPath = path.join(profile, 'books', bookId, 'content.txt')
    const originalInternalBytes = await readFile(internalBookPath)
    const corruptedDbBytes = Buffer.from(await readFile(liveDbPath))
    corruptedDbBytes.write('CORRUPTED-LIVE-SQLITE-HEADER', 0, 'utf8')
    await writeFile(liveDbPath, corruptedDbBytes)

    // Startup must not overwrite the corrupted database or touch book copies/original files.
    const degraded = await prepareApplicationStorage(profile)
    expect(degraded.backend).toBe('legacy')
    degraded.close()
    expect(await readFile(liveDbPath)).toEqual(corruptedDbBytes)
    expect(await readFile(internalBookPath)).toEqual(originalInternalBytes)
    expect(await readFile(sourceBook, 'utf8')).toBe(bookText)

    // Trying to recover with an invalid archive leaves the corrupted DB completely untouched.
    const invalidBackup = path.join(root, 'bad.congread-backup')
    await writeFile(invalidBackup, 'not-a-valid-backup', 'utf8')
    await expect(recoverCorruptDatabaseFromBackup(profile, invalidBackup)).rejects.toThrow()
    expect(await readFile(liveDbPath)).toEqual(corruptedDbBytes)

    // Recovering with a valid backup quarantines the corrupted copy and restores library/notes/progress.
    const result = await recoverCorruptDatabaseFromBackup(profile, validBackup)
    expect(path.basename(result.quarantinedDatabasePath)).toMatch(/^congread\.sqlite\.corrupt-/)
    expect(await readFile(result.quarantinedDatabasePath)).toEqual(corruptedDbBytes)
    const quarantinedBooksDir = (await readdir(profile)).find((name) => name.startsWith('books.corrupt-'))
    expect(quarantinedBooksDir).toBeDefined()
    expect(await readFile(path.join(profile, quarantinedBooksDir!, bookId, 'content.txt'))).toEqual(originalInternalBytes)
    expect(await readFile(sourceBook, 'utf8')).toBe(bookText)

    // Calling corrupt recovery on a now-healthy database must refuse without modifying anything.
    await expect(recoverCorruptDatabaseFromBackup(profile, validBackup)).rejects.toThrow('当前数据库状态正常')

    // Reopening via normal application storage succeeds in sqlite mode with full data intact.
    const restored = await prepareApplicationStorage(profile)
    try {
      expect(restored.backend).toBe('sqlite')
      const ctx = restored.repositories!
      const books = await ctx.library.list()
      expect(books).toHaveLength(1)
      expect(books[0]!.id).toBe(bookId)
      expect(books[0]!.progress.anchorOffset).toBe(7)
      const notes = await ctx.annotations.listMarks({ bookId, cursor: null, pageSize: 20 })
      expect(notes.items).toHaveLength(1)
      expect(notes.items[0]!.note).toBe('损坏前笔记')
      const conn = new DatabaseConnection(liveDbPath).open()
      try {
        expect(conn.database.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
      } finally {
        conn.close()
      }
    } finally {
      restored.close()
    }
  })
})
