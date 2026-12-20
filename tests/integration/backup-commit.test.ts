// @vitest-environment node
import { createHash, randomUUID } from 'node:crypto'
import { unlinkSync } from 'node:fs'
import { link, mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { createTestDatabase } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { BookImportService } from '../../src/main/services/book-import-service'
import { commitRestore } from '../../src/main/services/backup/commit-restore'
import { prepareRestoreSession } from '../../src/main/services/backup/restore-session'
import { beginPublication, stageResources, publishResources } from '../../src/main/services/backup/restore-files'

function library() {
  const storage = createTestDatabase()
  const context = createSqliteRepositoryContext(storage.connection)
  const profile = storage.directory
  const db = storage.connection.database
  async function add(body: string) {
    const file = path.join(profile, '样本.txt')
    await writeFile(file, body)
    return new BookImportService(profile, context.library).import(file)
  }
  return { ...storage, context, profile, db, add }
}

let local: ReturnType<typeof library>, other: ReturnType<typeof library>
let session: Awaited<ReturnType<typeof prepareRestoreSession>> | undefined
const text = '第一章\n江南春雨。'
const hash = (s: string) => createHash('sha256').update(s).digest('hex')
beforeEach(() => { local = library(); other = library() })
afterEach(async () => {
  await session?.candidate.cleanup()
  session = undefined
  local.dispose()
  other.dispose()
})
async function prepare() {
  const target = path.join(local.profile, '测试.congread-backup')
  await other.context.saveBackup!(other.profile, target, '0.3.0', () => {})
  session = await prepareRestoreSession(target, { userDataPath: local.profile, connection: local.connection, appVersion: '0.3.0' })
  return session
}

it('恢复正文、原始副本、封面、关联记录与设置，重开后仍可读，再次合并不重复', async () => {
  const book = await other.add(text)
  const ctx = other.context
  ctx.tags.setForBook(book.id, [ctx.tags.create('小说').id])
  await ctx.library.updateProgress(book.id, 4)
  await ctx.settings.update({ fontSize: 23 })
  await ctx.annotations.create(other.profile, {
    bookId: book.id, contentHash: book.contentHash, kind: 'note',
    start: { schemaVersion: 1, format: 'txt', offset: 4 }, end: { schemaVersion: 1, format: 'txt', offset: 8 },
    quote: '江南春雨', note: '春天',
  }, () => {})
  const now = new Date().toISOString()
  other.db.prepare('INSERT INTO reading_sessions VALUES (?,?,?,?,?,?,?)').run(randomUUID(), book.id, now, now, now, 2, 3)
  const id = randomUUID()
  await mkdir(path.join(other.profile, 'covers'))
  for (const suffix of ['.png', '-thumb.png']) await writeFile(path.join(other.profile, 'covers', id + suffix), 'png')
  const asset = { bytes: 3, hash: hash('png') }
  ctx.covers.replace(book.id, { id, mediaType: 'image/png', original: asset, thumbnail: asset })
  const first = await prepare()
  expect(await commitRestore(first, [])).toMatchObject({ new: 1 })
  await first.candidate.cleanup()
  local.connection.close()
  local.connection.open()
  for (const name of ['content.txt', 'source.bin']) {
    expect(await readFile(path.join(local.profile, 'books', book.id, name), 'utf8')).toBe(text)
  }
  expect(local.context.covers.current(book.id)?.original.hash).toBe(hash('png'))
  const restoredCover = local.context.covers.current(book.id)!
  expect(await readFile(path.join(local.profile, 'covers', restoredCover.id + '.png'), 'utf8')).toBe('png')
  expect(local.connection.database.prepare('SELECT note,quote FROM annotations').get())
    .toMatchObject({ note: '春天', quote: '江南春雨' })
  expect(local.connection.database.prepare('SELECT name FROM tags').get()?.name).toBe('小说')
  expect(local.connection.database.prepare('SELECT active_seconds FROM reading_sessions').get()?.active_seconds).toBe(2)
  expect((await local.context.library.list())[0]?.progress.anchorOffset).toBe(4)
  expect(await local.context.settings.get()).toMatchObject({ fontSize: 23 })
  const next = await prepare()
  expect(await commitRestore(next, [])).toMatchObject({ duplicate: 1 })
  for (const table of ['books', 'annotations', 'reading_sessions', 'reading_progress', 'tags', 'book_tags']) {
    expect(local.connection.database.prepare('SELECT count(*) AS n FROM ' + table).get()?.n).toBe(1)
  }
})

it.each(['staged', 'database', 'published'])('在 %s 阶段中断，回滚数据库和文件并由快照补回丢失的正文', async phase => {
  const original = await local.add('原有内容。')
  const filename = path.join(local.profile, 'books', original.id, 'content.txt')
  const added = await other.add(text)
  await other.context.library.updateProgress(added.id, 4)
  other.context.tags.setForBook(added.id, [other.context.tags.create('重试').id])
  await other.context.annotations.create(other.profile, {
    bookId: added.id, contentHash: added.contentHash, kind: 'note',
    start: { schemaVersion: 1, format: 'txt', offset: 4 }, end: { schemaVersion: 1, format: 'txt', offset: 8 },
    quote: '江南春雨', note: '仅一次',
  }, () => {})
  const now = new Date().toISOString()
  other.db.prepare('INSERT INTO reading_sessions VALUES (?,?,?,?,?,?,?)').run(randomUUID(), added.id, now, now, now, 2, 3)
  const current = await prepare()
  let reached = false
  await expect(commitRestore(current, [], { onPhase: point => {
    if (point !== phase) return
    reached = true
    if (point === 'published') unlinkSync(filename)
    throw new Error('故障注入')
  } })).rejects.toThrow()
  expect(reached).toBe(true)
  expect(local.context.books.exists(added.id)).toBe(false)
  expect(await readdir(path.join(local.profile, 'books'))).toEqual([original.id])
  expect(await readFile(filename, 'utf8')).toBe('原有内容。')
  expect(await readdir(path.join(local.profile, 'restore-pending'))).toEqual([])
  await current.candidate.cleanup()
  const archive = path.join(local.profile, '测试.congread-backup')
  const before = await readFile(archive)
  for (const fresh of [true, false]) {
    local.connection.close()
    local.connection.open()
    local.context.recoverRestores(local.profile)
    session = await prepareRestoreSession(archive, {
      userDataPath: local.profile, connection: local.connection, appVersion: '0.3.0',
    })
    expect(await commitRestore(session, [])).toEqual({
      new: fresh ? 1 : 0, duplicate: fresh ? 0 : 1, conflict: 0,
    })
    await session.candidate.cleanup()
    await session.snapshot.cleanup()
    const db = local.connection.database
    expect(db.prepare('SELECT count(*) AS n FROM books').get()?.n).toBe(2)
    for (const table of ['annotations', 'reading_sessions', 'book_tags', 'reading_progress']) {
      const query = 'SELECT * FROM ' + table + ' WHERE book_id=?'
      const expected = other.db.prepare(query).all(added.id)
      expect(expected).toHaveLength(1)
      expect(db.prepare(query).all(added.id)).toEqual(expected)
    }
    expect(await readdir(path.join(local.profile, 'restore-pending'))).toEqual([])
    expect(await readFile(path.join(local.profile, 'books', added.id, 'content.txt'), 'utf8')).toBe(text)
    expect(await readFile(filename, 'utf8')).toBe('原有内容。')
    expect((await readFile(archive)).equals(before)).toBe(true)
  }
  await current.snapshot.cleanup()
})

it('确认期间书库变化则拒绝过期计划，不抹去新增内容', async () => {
  await other.add(text)
  const current = await prepare()
  const later = await local.add('新增内容。')
  await expect(commitRestore(current, [])).rejects.toThrow()
  expect(local.context.books.exists(later.id)).toBe(true)
  expect(await local.context.books.list()).toHaveLength(1)
})

it.each(['local', 'incoming'] as const)('冲突选择 %s，沿用本机 ID、合并标签，保留本机设置', async prefer => {
  const original = await local.add(text)
  const incoming = await other.add(text)
  await local.context.settings.update({ fontSize: 27 })
  await other.context.settings.update({ fontSize: 18 })
  other.context.tags.setForBook(incoming.id, [other.context.tags.create('随笔').id])
  other.context.books.setMetadata(incoming.id, { title: '备份标题', author: '江南', description: null })
  await other.context.books.softDelete(incoming.id)
  const current = await prepare()
  await commitRestore(current, [{ contentHash: original.contentHash, prefer }])
  const row = local.db.prepare('SELECT id,title,deleted_at FROM books').get()!
  expect(row.id).toBe(original.id)
  expect(row.title).toBe(prefer === 'incoming' ? '备份标题' : original.title)
  expect(row.deleted_at !== null).toBe(prefer === 'incoming')
  expect(local.db.prepare('SELECT book_id FROM book_tags').get()?.book_id).toBe(original.id)
  expect(await local.context.settings.get()).toMatchObject({ fontSize: 27 })
})

it('目标目录已有文件时拒绝覆盖，保留原有目录与内容', async () => {
  const added = await other.add(text)
  const current = await prepare()
  const folder = path.join(local.profile, 'books', added.id)
  await mkdir(folder, { recursive: true })
  await writeFile(path.join(folder, 'content.txt'), '已有文件')
  await expect(commitRestore(current, [])).rejects.toThrow()
  expect(await readFile(path.join(folder, 'content.txt'), 'utf8')).toBe('已有文件')
  expect(local.context.books.exists(added.id)).toBe(false)
})

it('模拟发布后断电，冷启动只撤回本次未提交的硬链接', async () => {
  const book = await other.add(text)
  const relative = 'books/' + book.id + '/content.txt'
  const files = [{ source: relative, target: relative }]
  const root = beginPublication(local.profile)
  await stageResources(root, other.profile, files, { [relative]: hash(text) })
  publishResources(local.profile, root, files)
  local.connection.close()
  local.connection.open()
  local.context.recoverRestores(local.profile)
  local.context.recoverRestores(local.profile)
  expect(await readdir(path.join(local.profile, 'books'))).toEqual([])
})

it.each(['candidate', 'resource', 'snapshot'] as const)('预览后篡改 %s 时拒绝提交，保留本机库与文件', async kind => {
  const original = await local.add('本机旧书。')
  const incoming = await other.add(text)
  const current = await prepare()
  const targets = {
    candidate: current.candidate.databasePath,
    resource: path.join(current.candidate.root, 'books', incoming.id, 'content.txt'),
    snapshot: current.snapshot.archivePath,
  }
  await writeFile(targets[kind], 'tampered')
  let entered = false
  await expect(commitRestore(current, [], { onPhase: () => { entered = true } })).rejects.toThrow()
  expect(entered).toBe(false)
  expect(local.context.books.exists(incoming.id)).toBe(false)
  expect(await readFile(path.join(local.profile, 'books', original.id, 'content.txt'), 'utf8')).toBe('本机旧书。')
  expect(await readdir(path.join(local.profile, 'books'))).toEqual([original.id])
})

it('采用备份解决冲突后模拟写入中断，恢复原书名、书架位置与标签关联', async () => {
  const original = await local.add(text)
  const incoming = await other.add(text)
  const tag = local.context.tags.create('本机')
  local.context.tags.setForBook(original.id, [tag.id])
  other.context.tags.setForBook(incoming.id, [other.context.tags.create('备份').id])
  other.context.books.setMetadata(incoming.id, { title: '备份标题', author: null, description: null })
  await other.context.books.softDelete(incoming.id)
  const current = await prepare()
  let during: unknown
  await expect(commitRestore(current, [{ contentHash: original.contentHash, prefer: 'incoming' }], {
    onPhase(phase) {
      if (phase !== 'published') return
      during = local.db.prepare('SELECT title FROM books').get()?.title
      throw new Error('模拟提交前中断')
    },
  })).rejects.toThrow()
  expect(during).toBe('备份标题')
  expect(local.db.prepare('SELECT title,deleted_at FROM books').get()).toMatchObject({ title: original.title, deleted_at: null })
  expect(local.db.prepare('SELECT tag_id FROM book_tags').all()).toEqual([{ tag_id: tag.id }])
  expect(local.db.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok')
  expect(local.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
})

it('模拟提交后清理前断电，冷启动保留已入库的正文硬链接', async () => {
  const book = await local.add(text)
  const relative = 'books/' + book.id + '/content.txt'
  const root = beginPublication(local.profile)
  const files = [{ source: relative, target: relative }]
  await stageResources(root, local.profile, files, { [relative]: hash(text) })
  await unlink(path.join(local.profile, relative))
  await link(path.join(root, relative), path.join(local.profile, relative))
  local.connection.close()
  local.connection.open()
  local.context.recoverRestores(local.profile)
  expect(await readFile(path.join(local.profile, relative), 'utf8')).toBe(text)
  expect(await readdir(path.join(local.profile, 'restore-pending'))).toEqual([])
})
