// @vitest-environment node
import { createHash } from 'node:crypto'
import * as files from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { saveBackup } from '../../src/main/services/backup/save'
import { verifyBackupArchive } from '../../src/main/services/backup/verify-archive'
import { StreamingZipWriter } from '../../src/main/services/backup/zip-writer'
import { crc32, inflateRawSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DatabaseConnection } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { coverPaths } from '../../src/main/db/covers'
import { collectBackupToTempArchive } from '../../src/main/services/backup/snapshot-collector'
import { BookImportService } from '../../src/main/services/book-import-service'
import {
  BACKUP_CHECKSUMS_PATH,
  BACKUP_DATABASE_PATH,
  BACKUP_MANIFEST_PATH,
  parseBackupChecksums,
  parseBackupManifest,
  validateBackupManifestChecksums,
} from '../../src/shared/backup'

/** Independent test-only ZIP parser to verify standard ZIP structure, headers, CRC32 and payload bytes. */
function readZipEntries(archive: Buffer): Map<string, Buffer> {
  let eocdOffset = -1
  for (let i = archive.length - 22; i >= Math.max(0, archive.length - 65557); i -= 1) {
    if (archive.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i
      break
    }
  }
  expect(eocdOffset).toBeGreaterThanOrEqual(0)
  const totalEntries = archive.readUInt16LE(eocdOffset + 10)
  const cdOffset = archive.readUInt32LE(eocdOffset + 16)

  const out = new Map<string, Buffer>()
  let cursor = cdOffset
  for (let i = 0; i < totalEntries; i += 1) {
    expect(archive.readUInt32LE(cursor)).toBe(0x02014b50)
    const method = archive.readUInt16LE(cursor + 10)
    const expectedCrc = archive.readUInt32LE(cursor + 16)
    const compressedSize = archive.readUInt32LE(cursor + 20)
    const uncompressedSize = archive.readUInt32LE(cursor + 24)
    const nameLen = archive.readUInt16LE(cursor + 28)
    const extraLen = archive.readUInt16LE(cursor + 30)
    const commentLen = archive.readUInt16LE(cursor + 32)
    const localOffset = archive.readUInt32LE(cursor + 42)
    const name = archive.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8')
    cursor += 46 + nameLen + extraLen + commentLen

    expect(archive.readUInt32LE(localOffset)).toBe(0x04034b50)
    const localNameLen = archive.readUInt16LE(localOffset + 26)
    const localExtraLen = archive.readUInt16LE(localOffset + 28)
    expect(archive.readUInt32LE(localOffset + 14)).toBe(expectedCrc)
    expect(archive.readUInt32LE(localOffset + 18)).toBe(compressedSize)
    expect(archive.readUInt32LE(localOffset + 22)).toBe(uncompressedSize)

    const dataStart = localOffset + 30 + localNameLen + localExtraLen
    const raw = archive.subarray(dataStart, dataStart + compressedSize)
    const data = method === 0 ? Buffer.from(raw) : inflateRawSync(raw)
    expect(data.length).toBe(uncompressedSize)
    expect(crc32(data) >>> 0).toBe(expectedCrc)
    out.set(name, data)
  }
  return out
}

const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex')

describe('F18-02 一致性快照收集数据库、books、covers 并流式生成临时归档', () => {
  let root: string
  let userData: string
  let connection: DatabaseConnection

  beforeEach(async () => {
    root = await files.mkdtemp(path.join(tmpdir(), 'congread-backup-stage-'))
    userData = path.join(root, 'userData')
    await files.mkdir(userData, { recursive: true })
    connection = new DatabaseConnection(path.join(userData, 'facts.sqlite'), 1000, 'WAL').open()
  })

  afterEach(async () => {
    connection.close()
    await files.rm(root, { recursive: true, force: true })
  })

  it('F18-03 原子覆盖后可读取完整清单，拒绝用户数据目录和错误后缀', async () => {
    const context = createSqliteRepositoryContext(connection)
    const target = path.join(root, '书库.congread-backup')
    const source = path.join(root, '私有来源.txt')
    await files.writeFile(source, '第一章\n正文。')
    await new BookImportService(userData, context.library).import(source)
    const db = connection.database
    const time = new Date().toISOString()
    db.prepare("INSERT INTO import_jobs(id,state,total_items,created_at) VALUES ('job','completed',1,?)").run(time)
    db.prepare(`INSERT INTO import_items(id,job_id,item_index,source_name,source_path,state,created_at,updated_at)
      VALUES ('item','job',0,'私有来源.txt',?,'success',?,?)`).run(source, time, time)
    await files.writeFile(target, '原文件')
    await context.saveBackup!(userData, target, '0.3.0', () => {})
    const archive = readZipEntries(await files.readFile(target))
    expect(archive.has(BACKUP_MANIFEST_PATH)).toBe(true)
    expect(archive.has(BACKUP_DATABASE_PATH)).toBe(true)
    const verified = await verifyBackupArchive(target, undefined, root)
    try {
      expect(await files.readFile(verified.databasePath)).toEqual(archive.get(BACKUP_DATABASE_PATH))
      expect(verified.manifest.counts.books).toBe(1)
    } finally { await verified.cleanup() }
    for (const bytes of archive.values()) expect(bytes.includes(Buffer.from(root))).toBe(false)
    expect(db.prepare('SELECT original_path FROM books').get()).toMatchObject({ original_path: source })
    expect(db.prepare('SELECT source_path FROM import_items').get()).toMatchObject({ source_path: source })
    for (const invalid of [target + '.txt', path.join(userData, '库.congread-backup')]) {
      await expect(context.saveBackup!(userData, invalid, '0.3.0', () => {})).rejects.toThrow()
    }
    expect((await files.readdir(root)).sort()).toEqual(['userData', '书库.congread-backup', '私有来源.txt'])
  })

  it.each([true, false])('F18-03 提交前取消清理临时文件，已有目标 %s', async exists => {
    createSqliteRepositoryContext(connection)
    const target = path.join(root, '库.congread-backup')
    if (exists) await files.writeFile(target, '保留')
    const before = await files.readdir(root)
    let calls = 0
    await expect(saveBackup({ userDataPath: userData, connection, appVersion: '0.3.0' }, target, () => {
      if (++calls === 3) throw new Error('撤销授权')
    })).rejects.toThrow('撤销授权')
    expect(await files.readdir(root)).toEqual(before)
    if (exists) expect(await files.readFile(target, 'utf8')).toBe('保留')
    expect(await files.readdir(path.join(userData, 'backup-staging'))).toEqual([])
  })

  it('F18-04 高压缩比正文回退至 STORE，拒绝路径逃逸、符号链接、伪造大小、坏摘要及截断', async () => {
    const context = createSqliteRepositoryContext(connection)
    const source = path.join(root, '重复.txt')
    const body = '第一章\n' + '重复正文。'.repeat(30000)
    await files.writeFile(source, body)
    const book = await new BookImportService(userData, context.library).import(source)
    const target = path.join(root, '库.congread-backup')
    await context.saveBackup!(userData, target, '0.3.0', () => {})
    const scratch = await files.mkdtemp(path.join(root, '验包-'))
    const verified = await verifyBackupArchive(target, undefined, scratch)
    const name = 'books/' + book.id + '/content.txt'
    try {
      expect(await files.readFile(path.join(verified.root, name), 'utf8')).toBe(body)
    } finally { await verified.cleanup() }
    const zip = await files.readFile(target)
    const central = zip.readUInt32LE(zip.length - 6)
    const record = zip.indexOf(name, central) - 46
    const local = zip.readUInt32LE(record + 42)
    expect(zip.readUInt16LE(record + 10)).toBe(0)
    async function reject(bytes: Buffer) {
      await files.writeFile(target, bytes)
      await expect(verifyBackupArchive(target, undefined, scratch)).rejects.toThrow()
      expect(await files.readdir(scratch)).toEqual([])
    }
    await reject(zip.subarray(0, -1))
    const slip = Buffer.from(zip)
    for (const offset of [record + 46, local + 30]) slip.write('../bad', offset)
    await reject(slip)
    const link = Buffer.from(zip)
    link.writeUInt16LE(0o120777, record + 40)
    await reject(link)
    const bomb = Buffer.from(zip)
    const meta = zip.indexOf(BACKUP_MANIFEST_PATH, central) - 46
    const prefix = zip.readUInt32LE(meta + 42)
    expect(zip.readUInt16LE(meta + 10)).toBe(8)
    const packed = bomb.readUInt32LE(meta + 20)
    bomb.writeUInt32LE(packed * 101, meta + 24)
    bomb.writeUInt32LE(packed * 101, prefix + 22)
    await reject(bomb)
    const mismatch = Buffer.from(zip)
    mismatch[local + 30] = 65
    await reject(mismatch)
    const oversized = Buffer.from(zip)
    oversized.writeUInt32LE(1, meta + 24)
    oversized.writeUInt32LE(1, prefix + 22)
    await reject(oversized)
    const tampered = path.join(root, '修改.congread-backup')
    const writer = await StreamingZipWriter.open(tampered)
    for (const [key, data] of readZipEntries(zip)) {
      if (key === name) data[0] = 0
      await writer.addBuffer(key, data)
    }
    await writer.finish()
    await reject(await files.readFile(tampered))
  })

  it('收集完整事实库快照（含回收站/封面/标签/批注/统计/设置）、books 与 covers，流式计算摘要且排除 search-cache 与点文件', async () => {
    const context = createSqliteRepositoryContext(connection)
    const importer = new BookImportService(userData, context.library)

    const source1 = path.join(root, '江南烟雨.txt')
    const source2 = path.join(root, '塞北孤烟.txt')
    const text1 = '第一章 细雨\n\n江南春雨绵绵不断。\n'
    const text2 = '第一章 大漠\n\n大漠孤烟直，长河落日圆。\n'
    await files.writeFile(source1, text1, 'utf8')
    await files.writeFile(source2, text2, 'utf8')
    const originalBytes1 = await files.readFile(source1)

    const book1 = await importer.import(source1)
    const book2 = await importer.import(source2)

    // 写入元数据、标签、阅读进度、书签、笔记、阅读统计、设置与受控封面
    context.books.setMetadata(book1.id, { title: '江南烟雨录', author: '青衣', description: '江南札记' })
    const tag = context.tags.create('古典')
    context.tags.setForBook(book1.id, [tag.id])
    await context.library.updateProgress(book1.id, 6)
    const quoteOffset = text1.indexOf('江南春雨')
    await context.annotations.create(userData, {
      bookId: book1.id, contentHash: book1.contentHash, kind: 'bookmark',
      start: { schemaVersion: 1, format: 'txt', offset: quoteOffset }, end: null, quote: null, note: null,
    }, () => undefined)
    await context.annotations.create(userData, {
      bookId: book1.id, contentHash: book1.contentHash, kind: 'note',
      start: { schemaVersion: 1, format: 'txt', offset: quoteOffset },
      end: { schemaVersion: 1, format: 'txt', offset: quoteOffset + 4 },
      quote: '江南春雨', note: '值得细读',
    }, () => undefined)
    await context.settings.update({ themeMode: 'dark', fontSize: 22 })
    connection.database.prepare(
      `INSERT INTO reading_sessions (id, book_id, started_at, last_activity_at, ended_at, active_seconds, estimated_characters)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run('session-1', book1.id, '2026-12-18T01:00:00.000Z', '2026-12-18T01:10:00.000Z', '2026-12-18T01:10:00.000Z', 600, 1500)

    const coverId = '33333333-3333-4333-8333-333333333333'
    const paths = coverPaths({ id: coverId, mediaType: 'image/png' })
    const coverBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])
    const thumbBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 5, 6, 7, 8])
    await files.mkdir(path.join(userData, 'covers'), { recursive: true })
    await files.writeFile(path.join(userData, ...paths.original.split('/')), coverBytes)
    await files.writeFile(path.join(userData, ...paths.thumbnail.split('/')), thumbBytes)
    context.covers.replace(book1.id, {
      id: coverId,
      mediaType: 'image/png',
      original: { bytes: coverBytes.length, hash: sha256(coverBytes) },
      thumbnail: { bytes: thumbBytes.length, hash: sha256(thumbBytes) },
    })

    // 将 book2 移入回收站，同时制造应被排除的 search-cache 和隐藏点文件
    await context.books.softDelete(book2.id)
    await files.mkdir(path.join(userData, 'search-cache'), { recursive: true })
    await files.writeFile(path.join(userData, 'search-cache', `${book1.id}.sqlite`), 'cache-bytes', 'utf8')
    await files.writeFile(path.join(userData, 'books', book1.id, '.temporary-marker'), 'ignore', 'utf8')

    const progressPhases: string[] = []
    const staged = await collectBackupToTempArchive({
      userDataPath: userData,
      connection,
      appVersion: '0.3.0',
      onProgress: p => progressPhases.push(p.phase),
    })

    try {
      expect(progressPhases).toContain('snapshot')
      expect(progressPhases).toContain('archive')
      expect(progressPhases).toContain('finalize')
      expect(staged.manifest.counts).toMatchObject({
        books: 2,
        deletedBooks: 1,
        annotations: 2,
        tags: 1,
        readingSessions: 1,
        coverAssets: 2,
      })

      const archiveBuffer = await files.readFile(staged.archivePath)
      expect(archiveBuffer.length).toBe(staged.archiveBytes)
      const entries = readZipEntries(archiveBuffer)

      // 校验 manifest.json 与 checksums.json 内容和自洽性
      const parsedManifest = parseBackupManifest(JSON.parse(entries.get(BACKUP_MANIFEST_PATH)!.toString('utf8')))
      const parsedChecksums = parseBackupChecksums(JSON.parse(entries.get(BACKUP_CHECKSUMS_PATH)!.toString('utf8')))
      expect(parsedManifest).toEqual(staged.manifest)
      expect(parsedChecksums).toEqual(staged.checksums)
      expect(validateBackupManifestChecksums(parsedManifest, parsedChecksums)).toEqual({ ok: true })

      // 校验每一个文件摘要与字节完全一致，且不含 search-cache 或点文件
      for (const [entryPath, expectedHash] of Object.entries(parsedChecksums.files)) {
        const bytes = entries.get(entryPath)
        expect(bytes, entryPath).toBeDefined()
        expect(sha256(bytes!), entryPath).toBe(expectedHash)
      }
      expect([...entries.keys()].some(key => key.includes('search-cache') || key.includes('.temporary-marker'))).toBe(false)
      expect(entries.get(paths.original)?.equals(coverBytes)).toBe(true)
      expect(entries.get(paths.thumbnail)?.equals(thumbBytes)).toBe(true)
      expect(entries.get(`books/${book1.id}/content.txt`)?.toString('utf8')).toBe(text1)
      expect(entries.get(`books/${book2.id}/content.txt`)?.toString('utf8')).toBe(text2)

      // 独立打开归档内的 database.sqlite 验证全部表数据完整保留（且不依赖 WAL）
      const extractedDbPath = path.join(root, 'extracted.sqlite')
      await files.writeFile(extractedDbPath, entries.get(BACKUP_DATABASE_PATH)!)
      const extractedDb = new DatabaseSync(extractedDbPath, { readOnly: true })
      try {
        expect((extractedDb.prepare('SELECT COUNT(*) AS n FROM books').get() as { n: number }).n).toBe(2)
        expect((extractedDb.prepare('SELECT COUNT(*) AS n FROM books WHERE deleted_at IS NOT NULL').get() as { n: number }).n).toBe(1)
        expect((extractedDb.prepare('SELECT theme, font_size FROM reader_settings WHERE id = 1').get())).toMatchObject({ theme: 'dark', font_size: 22 })
        expect((extractedDb.prepare('SELECT COUNT(*) AS n FROM annotations').get() as { n: number }).n).toBe(2)
        expect((extractedDb.prepare('SELECT COUNT(*) AS n FROM reading_sessions').get() as { n: number }).n).toBe(1)
      } finally {
        extractedDb.close()
      }

      // 确认用户原始文件丝毫未动
      expect((await files.readFile(source1)).equals(originalBytes1)).toBe(true)
    } finally {
      await staged.cleanup()
    }
    // 清理后临时目录彻底消失
    await expect(files.stat(staged.tempDir)).rejects.toThrow()
  })

  it.each([false, true])('归档收尾取消时清理临时目录（已写完 %s）', async (finished) => {
    createSqliteRepositoryContext(connection)
    const controller = new AbortController()
    const stagingRoot = path.join(userData, 'backup-staging')
    await expect(collectBackupToTempArchive({
      userDataPath: userData, connection, appVersion: '0.3.0', stagingRoot,
      signal: controller.signal,
      onProgress({ phase, completedUnits, totalUnits }) {
        if (phase === 'finalize' && (completedUnits === totalUnits) === finished) controller.abort()
      },
    })).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(await files.readdir(stagingRoot)).toEqual([])
  })

  it('取消或缺失受控书籍文件时立即中止并彻底清理临时目录', async () => {
    const context = createSqliteRepositoryContext(connection)
    const importer = new BookImportService(userData, context.library)
    const source = path.join(root, '样书.txt')
    await files.writeFile(source, '第一章 测试\n\n正文内容。\n', 'utf8')
    const book = await importer.import(source)

    // 1. 已取消信号直接拒绝且无临时目录残留
    const stagingRoot = path.join(userData, 'backup-staging')
    const controller = new AbortController()
    controller.abort()
    await expect(collectBackupToTempArchive({
      userDataPath: userData,
      connection,
      appVersion: '0.3.0',
      stagingRoot,
      signal: controller.signal,
    })).rejects.toMatchObject({ code: 'CANCELLED' })

    // 2. 书籍正文文件被意外删除时拒绝生成残缺备份并清理临时目录
    await files.rm(path.join(userData, 'books', book.id, 'content.txt'))
    await expect(collectBackupToTempArchive({
      userDataPath: userData,
      connection,
      appVersion: '0.3.0',
      stagingRoot,
    })).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    expect(await files.readdir(stagingRoot)).toEqual([])
  })
})
