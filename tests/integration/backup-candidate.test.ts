// @vitest-environment node
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { DatabaseConnection } from '../../src/main/db/connection'
import { migrateDatabase } from '../../src/main/db/migrations'
import { DATABASE_MIGRATIONS } from '../../src/main/db/schema'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { BookImportService } from '../../src/main/services/book-import-service'
import { prepareRestoreCandidate } from '../../src/main/services/backup/candidate'
import { saveBackup } from '../../src/main/services/backup/save'
import { createRollbackSnapshot, prepareRestoreSession } from '../../src/main/services/backup/restore-session'

let root: string, profile: string, scratch: string, target: string
let connection: DatabaseConnection
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'candidate-'))
  profile = path.join(root, 'profile')
  scratch = path.join(root, 'scratch')
  await mkdir(scratch)
  connection = new DatabaseConnection(path.join(profile, 'facts.sqlite'), 1000, 'DELETE').open()
  target = path.join(root, 'test.congread-backup')
})
afterEach(async () => {
  connection.close()
  await rm(root, { recursive: true, force: true })
})

async function exportCandidate() {
  await saveBackup({ connection, userDataPath: profile, appVersion: '0.3.0' }, target, () => {})
}

it('F18-06 候选通过后快照当前书库，跨连接重开可读且保留本机来源、设置与正文', async () => {
  const context = createSqliteRepositoryContext(connection)
  const options = { connection, userDataPath: profile, appVersion: '0.3.0' }
  await writeFile(target, '损坏')
  await expect(prepareRestoreSession(target, options)).rejects.toThrow()
  expect(await readdir(profile)).not.toContain('restore-snapshots')
  await exportCandidate()
  const source = path.join(root, '旧书.txt')
  await writeFile(source, '第一章\n原始内容。')
  const book = await new BookImportService(profile, context.library).import(source)
  await context.settings.update({ fontSize: 23 })
  const { candidate, snapshot, plan } = await prepareRestoreSession(target, options)
  try {
    expect(plan.counts).toEqual({ new: 0, duplicate: 0, conflict: 0 })
    expect(candidate.sourceManifest.counts.books).toBe(0)
    expect(snapshot.manifest.counts.books).toBe(1)
    connection.close()
    const rollback = await prepareRestoreCandidate(snapshot.archivePath)
    try {
      const copy = new DatabaseConnection(rollback.databasePath, 1000, 'DELETE').open()
      try {
        expect(copy.database.prepare('SELECT original_path FROM books').get()).toMatchObject({ original_path: source })
        expect(copy.database.prepare('SELECT font_size FROM reader_settings').get()).toMatchObject({ font_size: 23 })
      } finally { copy.close() }
      expect(await readFile(path.join(rollback.root, 'books', book.id, 'content.txt'), 'utf8')).toBe('第一章\n原始内容。')
    } finally { await rollback.cleanup() }
  } finally {
    await candidate.cleanup()
    await snapshot.cleanup()
  }
  expect(await readdir(path.join(profile, 'restore-snapshots'))).toEqual([])
})

it('F18-06 取消或快照回读失败时终止恢复，不发布新快照、不删除旧快照', async () => {
  const context = createSqliteRepositoryContext(connection)
  const options = { connection, userDataPath: profile, appVersion: '0.3.0' }
  await exportCandidate()
  const previous = await createRollbackSnapshot(options)
  const folder = path.dirname(previous.archivePath)
  const before = await readFile(previous.archivePath)
  const controller = new AbortController()
  await expect(prepareRestoreSession(target, { ...options, signal: controller.signal,
    onProgress: progress => { if (progress.phase === 'finalize') controller.abort() },
  })).rejects.toThrow()
  const source = path.join(root, '原文.txt')
  await writeFile(source, '第一章\n完好正文。')
  const book = await new BookImportService(profile, context.library).import(source)
  const content = path.join(profile, 'books', book.id, 'content.txt')
  await writeFile(content, '摘要不符')
  await expect(prepareRestoreSession(target, options)).rejects.toThrow(/正文摘要/)
  expect(await readFile(content, 'utf8')).toBe('摘要不符')
  expect(await readdir(folder)).toEqual([path.basename(previous.archivePath)])
  expect(before.equals(await readFile(previous.archivePath))).toBe(true)
})

it.each([1, 2, 3, 4])('仅迁移隔离副本 v%i，保留来源库及归档字节', async version => {
  migrateDatabase(connection, DATABASE_MIGRATIONS.slice(0, version))
  await exportCandidate()
  const before = await readFile(connection.filename)
  const archive = await readFile(target)
  const candidate = await prepareRestoreCandidate(target, undefined, scratch)
  try {
    expect(candidate.sourceManifest.schemaVersion).toBe(version)
    const copy = new DatabaseConnection(candidate.databasePath, 1000, 'DELETE').open()
    try {
      expect(copy.database.prepare('SELECT max(version) AS v FROM schema_migrations').get())
        .toMatchObject({ v: DATABASE_MIGRATIONS.length })
      expect(copy.database.prepare('SELECT * FROM chapter_hidden_choices').all()).toEqual([])
    } finally { copy.close() }
    expect(before.equals(await readFile(connection.filename))).toBe(true)
    expect(archive.equals(await readFile(target))).toBe(true)
  } finally { await candidate.cleanup() }
  expect(await readdir(scratch)).toEqual([])
})

it.each([
  ['未来版本', "INSERT INTO schema_migrations VALUES (99,'future','unknown','unknown')", /版本过新/],
  ['迁移摘要', "UPDATE schema_migrations SET checksum='changed' WHERE version=1", /.+/],
  ['伪造结构', 'CREATE TRIGGER injected AFTER INSERT ON tags BEGIN DELETE FROM books; END', /结构/],
  ['外键', "PRAGMA foreign_keys=OFF; INSERT INTO book_tags VALUES ('missing','missing','2026-12-18T00:00:00Z')", /完整性/],
  ['正文摘要', "UPDATE books SET content_hash=lower(hex(zeroblob(32)))", /正文摘要/],
] as const)('归档自身校验正确但%s异常时拒绝，清理候选且原库不变', async (_, sql, reason) => {
  const context = createSqliteRepositoryContext(connection)
  const source = path.join(root, '原文.txt')
  await writeFile(source, '第一章\n原文内容。')
  await new BookImportService(profile, context.library).import(source)
  connection.database.exec(sql)
  await exportCandidate()
  const before = await readFile(connection.filename)
  await expect(prepareRestoreCandidate(target, undefined, scratch)).rejects.toThrow(reason)
  expect(await readdir(scratch)).toEqual([])
  expect(before.equals(await readFile(connection.filename))).toBe(true)
})
