// @vitest-environment node
import { createHash, randomUUID } from 'node:crypto'
import { access, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DatabaseConnection } from '../../src/main/db/connection'
import { coverPaths } from '../../src/main/db/covers'
import { createSqliteRepositoryContext, type SqliteRepositoryContext } from '../../src/main/db/repositories'
import { BookImportService } from '../../src/main/services/book-import-service'
import { recoverImports } from '../../src/main/services/import/recovery'
import { TaskCoordinator } from '../../src/main/services/tasks/coordinator'
import { EmptyTrashService } from '../../src/main/services/trash/empty-trash-service'
import { PURGE_MANIFEST_FILE, recoverPurgeTrash, TrashPurgeService } from '../../src/main/services/trash/purge-service'

async function exists(target: string): Promise<boolean> {
  try { await access(target); return true } catch { return false }
}

async function seedBookWithAssets(
  root: string,
  userData: string,
  context: SqliteRepositoryContext,
  importer: BookImportService,
  name: string,
  content: string,
) {
  const sourcePath = path.join(root, `${name}.txt`)
  await writeFile(sourcePath, content, 'utf8')
  const book = await importer.import(sourcePath)
  await context.library.updateProgress(book.id, Math.min(3, content.length))

  const coverId = randomUUID()
  const coverBytes = Buffer.from(`cover-${name}`)
  const thumbBytes = Buffer.from(`thumb-${name}`)
  const cover = coverPaths({ id: coverId, mediaType: 'image/png' })
  await mkdir(path.join(userData, 'covers'), { recursive: true })
  await writeFile(path.join(userData, cover.original), coverBytes)
  await writeFile(path.join(userData, cover.thumbnail), thumbBytes)
  context.covers.replace(book.id, {
    id: coverId,
    mediaType: 'image/png',
    original: { bytes: coverBytes.length, hash: createHash('sha256').update(coverBytes).digest('hex') },
    thumbnail: { bytes: thumbBytes.length, hash: createHash('sha256').update(thumbBytes).digest('hex') },
  })

  const searchCache = path.join(userData, 'search-cache', `${book.id}.sqlite`)
  await mkdir(path.dirname(searchCache), { recursive: true })
  await writeFile(searchCache, Buffer.from(`cache-${name}`))

  const receipt = await importer.delete(book.id)
  if (receipt === true) throw new Error('Expected SQLite soft delete receipt')
  return { book, sourcePath, content, cover, coverBytes, thumbBytes, searchCache, deletedAt: receipt.deletedAt }
}

describe('F16-09 回收站各阶段故障注入：数据/文件一致性、恢复与幂等清理', () => {
  let root: string
  let userData: string
  let connection: DatabaseConnection
  let context: SqliteRepositoryContext
  let importer: BookImportService
  let purgeService: TrashPurgeService
  let tick: number

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'congread-trash-faults-'))
    userData = path.join(root, 'user-data')
    await mkdir(userData, { recursive: true })
    tick = 0
    connection = new DatabaseConnection(path.join(root, 'library.sqlite')).open()
    context = createSqliteRepositoryContext(connection, () => new Date(Date.UTC(2026, 11, 18, 8, 0, tick++)).toISOString())
    importer = new BookImportService(userData, context.library)
    purgeService = new TrashPurgeService(userData, context.books)
  })

  afterEach(async () => {
    context.close()
    await rm(root, { recursive: true, force: true })
  })

  it('阶段 1：临时垃圾根目录被普通文件占用时拒绝执行，不改动数据库与任何文件', async () => {
    const seeded = await seedBookWithAssets(root, userData, context, importer, '根目录占用', '阶段一正文')
    await writeFile(purgeService.trashRoot, 'not-a-directory', 'utf8')

    await expect(purgeService.purgeBook(seeded.book.id, seeded.deletedAt)).rejects.toThrow()
    expect(context.books.exists(seeded.book.id)).toBe(true)
    expect(await readFile(path.join(userData, 'books', seeded.book.id, 'content.txt'), 'utf8')).toBe(seeded.content)
    expect(await readFile(path.join(userData, seeded.cover.original))).toEqual(seeded.coverBytes)
    expect(await readFile(seeded.searchCache)).toEqual(Buffer.from('cache-根目录占用'))
    expect(await readFile(seeded.sourcePath, 'utf8')).toBe(seeded.content)
  })

  it('阶段 2：封面移入遇到异常目标（第二张封面被替换为目录）时，已移入的书籍目录与首张封面全部移回', async () => {
    const seeded = await seedBookWithAssets(root, userData, context, importer, '封面半程故障', '阶段二正文')
    const thumbPath = path.join(userData, seeded.cover.thumbnail)
    await rm(thumbPath, { force: true })
    await mkdir(thumbPath)

    await expect(purgeService.purgeBook(seeded.book.id, seeded.deletedAt)).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    expect(context.books.exists(seeded.book.id)).toBe(true)
    expect(await readFile(path.join(userData, 'books', seeded.book.id, 'content.txt'), 'utf8')).toBe(seeded.content)
    expect(await readFile(path.join(userData, seeded.cover.original))).toEqual(seeded.coverBytes)
    expect(await readFile(seeded.searchCache)).toEqual(Buffer.from('cache-封面半程故障'))
    expect(await readdir(purgeService.trashRoot)).toEqual([])
    expect(await readFile(seeded.sourcePath, 'utf8')).toBe(seeded.content)
  })

  it('阶段 3 与 4：移入完成后、事务前与事务内（AFTER DELETE 触发器）故障均完整回滚，解除故障后重试成功', async () => {
    const seeded = await seedBookWithAssets(root, userData, context, importer, '事务边界', '阶段三四正文')

    // 阶段 3：全部文件移入临时垃圾目录后、进入数据库事务前抛出异常
    await expect(purgeService.purgeBook(seeded.book.id, seeded.deletedAt, {
      afterStage: () => { throw new Error('injected failure before db transaction') },
    })).rejects.toThrow('injected failure before db transaction')

    expect(context.books.exists(seeded.book.id)).toBe(true)
    expect(await readFile(path.join(userData, 'books', seeded.book.id, 'content.txt'), 'utf8')).toBe(seeded.content)
    expect(await readFile(path.join(userData, seeded.cover.original))).toEqual(seeded.coverBytes)
    expect(await readFile(seeded.searchCache)).toEqual(Buffer.from('cache-事务边界'))
    expect(await readdir(purgeService.trashRoot)).toEqual([])

    // 阶段 4：SQLite AFTER DELETE 触发器中止事务（模拟外键/级联提交失败）
    connection.database.exec(`CREATE TRIGGER fail_after_delete AFTER DELETE ON books
      BEGIN SELECT RAISE(ABORT, 'injected after delete failure'); END`)
    await expect(purgeService.purgeBook(seeded.book.id, seeded.deletedAt)).rejects.toThrow()
    connection.database.exec('DROP TRIGGER fail_after_delete')

    expect(context.books.exists(seeded.book.id)).toBe(true)
    expect(connection.database.prepare('SELECT count(*) AS count FROM reading_progress WHERE book_id = ?').get(seeded.book.id)).toEqual({ count: 1 })
    expect(connection.database.prepare('SELECT count(*) AS count FROM assets WHERE book_id = ?').get(seeded.book.id)).toEqual({ count: 2 })
    expect(await readFile(path.join(userData, 'books', seeded.book.id, 'content.txt'), 'utf8')).toBe(seeded.content)
    expect(await readFile(path.join(userData, seeded.cover.original))).toEqual(seeded.coverBytes)
    expect(await readFile(seeded.searchCache)).toEqual(Buffer.from('cache-事务边界'))
    expect(await readdir(purgeService.trashRoot)).toEqual([])

    // 解除故障后重试可一次彻底删除
    const purged = await purgeService.purgeBook(seeded.book.id, seeded.deletedAt)
    expect(purged.cleaned).toBe(true)
    expect(context.books.exists(seeded.book.id)).toBe(false)
    expect(await exists(path.join(userData, 'books', seeded.book.id))).toBe(false)
    expect(await exists(seeded.searchCache)).toBe(false)
    expect(await exists(path.join(userData, seeded.cover.original))).toBe(false)
    expect(await readFile(seeded.sourcePath, 'utf8')).toBe(seeded.content)
  })

  it('阶段 5：回滚移回遇到目标路径被外部占位时保留暂存目录不丢文件，解除占位后启动恢复完整还原', async () => {
    const seeded = await seedBookWithAssets(root, userData, context, importer, '回滚占位', '阶段五正文')
    const bookDir = path.join(userData, 'books', seeded.book.id)
    let capturedStaging = ''

    await expect(purgeService.purgeBook(seeded.book.id, seeded.deletedAt, {
      afterStage: async (staging) => {
        capturedStaging = staging
        // 模拟外部进程在回滚前占用了原目录位置
        await mkdir(bookDir)
        await writeFile(path.join(bookDir, 'occupier.txt'), 'external', 'utf8')
        throw new Error('injected failure with occupied destination')
      },
    })).rejects.toThrow('injected failure with occupied destination')

    // 外部占位不被覆盖，暂存目录中的书籍正文完整保留（绝不丢文件）
    expect(await readFile(path.join(bookDir, 'occupier.txt'), 'utf8')).toBe('external')
    expect(await readFile(path.join(capturedStaging, 'book', 'content.txt'), 'utf8')).toBe(seeded.content)
    // 未解决占位时启动恢复拒绝静默丢弃
    await expect(recoverPurgeTrash(userData, context.books)).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    expect(await exists(capturedStaging)).toBe(true)

    // 清除占位后，启动恢复完整移回并清理暂存目录，且与 recoverImports 协同正常
    await rm(bookDir, { recursive: true, force: true })
    expect(await recoverPurgeTrash(userData, context.books)).toEqual({ restored: 1, cleaned: 0, skipped: 0 })
    expect(await recoverImports(userData, context.library)).toEqual({ recovered: 0, cleaned: 0 })
    expect(await exists(capturedStaging)).toBe(false)
    expect(await readFile(path.join(bookDir, 'content.txt'), 'utf8')).toBe(seeded.content)
    expect(await readFile(path.join(userData, seeded.cover.original))).toEqual(seeded.coverBytes)
    expect(await readFile(seeded.searchCache)).toEqual(Buffer.from('cache-回滚占位'))

    context.books.restoreFromTrash(seeded.book.id, seeded.deletedAt)
    expect((await importer.read(seeded.book.id)).text).toBe(seeded.content)
    expect(await recoverPurgeTrash(userData, context.books)).toEqual({ restored: 0, cleaned: 0, skipped: 0 })
  })

  it('阶段 6：提交后清理残留索引/sidecar 时遇到符号链接失败，保留暂存目录供修复后幂等重清，不影响其他书籍', async () => {
    const victim = await seedBookWithAssets(root, userData, context, importer, '待清书', '待清正文')
    const healthy = await seedBookWithAssets(root, userData, context, importer, '健康书', '健康正文')
    context.books.restoreFromTrash(healthy.book.id, healthy.deletedAt)

    const sidecar = path.join(userData, 'search-cache', `${victim.book.id}.sqlite-wal`)
    const retainedDir = path.join(userData, 'search-cache', `${victim.book.id}.${randomUUID()}.retained`)
    const externalDir = path.join(root, 'external-keep')
    await mkdir(externalDir, { recursive: true })
    await writeFile(path.join(externalDir, 'keep.txt'), 'safe', 'utf8')
    await writeFile(sidecar, Buffer.from('wal-residue'))
    // 将封存目录替换为 junction，触发清理顺序中断
    await symlink(externalDir, retainedDir, 'junction')

    const result = await purgeService.purgeBook(victim.book.id, victim.deletedAt)
    expect(result.cleaned).toBe(false)
    // 因为先清理残留缓存再删暂存目录，暂存目录保留作为未清理凭证，且外部目录未受触碰
    expect(await exists(result.stagingDirectory)).toBe(true)
    expect(await readFile(path.join(externalDir, 'keep.txt'), 'utf8')).toBe('safe')
    expect(context.books.exists(victim.book.id)).toBe(false)

    // 替换为受控封存目录后，重启恢复幂等清理全部残留且不影响健康书
    await rm(retainedDir, { recursive: true, force: true })
    await mkdir(retainedDir, { recursive: true })
    await writeFile(path.join(retainedDir, 'index.sqlite'), Buffer.from('controlled-retained'))

    expect(await recoverPurgeTrash(userData, context.books)).toEqual({ restored: 0, cleaned: 1, skipped: 0 })
    expect(await exists(result.stagingDirectory)).toBe(false)
    expect(await exists(retainedDir)).toBe(false)
    expect(await exists(sidecar)).toBe(false)
    expect(await recoverPurgeTrash(userData, context.books)).toEqual({ restored: 0, cleaned: 0, skipped: 0 })

    expect((await importer.read(healthy.book.id)).text).toBe('健康正文')
    expect(await readFile(healthy.searchCache)).toEqual(Buffer.from('cache-健康书'))
    expect(await readFile(victim.sourcePath, 'utf8')).toBe('待清正文')
    expect(await readFile(healthy.sourcePath, 'utf8')).toBe('健康正文')
  })

  it('阶段 8：清空回收站混合注入（首本事务前故障、次本清理阶段故障、末本全成功），恢复与重跑保持最终一致', async () => {
    const first = await seedBookWithAssets(root, userData, context, importer, '甲混合', '甲正文')
    const second = await seedBookWithAssets(root, userData, context, importer, '乙混合', '乙正文')
    const third = await seedBookWithAssets(root, userData, context, importer, '丙混合', '丙正文')

    const coordinator = new TaskCoordinator()
    let failFirst = true
    let secondStaging = ''
    try {
      const emptyService = new EmptyTrashService({
        coordinator,
        listTrashPage: request => context.libraryOrganization.trashPage(request),
        purgeBook: async (bookId, deletedAt) => {
          if (bookId === first.book.id && failFirst) {
            await purgeService.purgeBook(bookId, deletedAt, {
              afterStage: () => { throw new Error('first-stage-fault') },
            })
            return
          }
          if (bookId === second.book.id) {
            const res = await purgeService.purgeBook(bookId, deletedAt, {
              beforeCleanup: () => { throw new Error('second-cleanup-fault') },
            })
            secondStaging = res.stagingDirectory
            return
          }
          await purgeService.purgeBook(bookId, deletedAt)
        },
      })

      const run1 = emptyService.start()
      await new Promise<void>(resolve => {
        const unsub = coordinator.subscribe(snaps => {
          if (snaps.find(s => s.id === run1.taskId)?.finishedAt !== null) { unsub(); resolve() }
        })
      })

      const status1 = emptyService.getStatus(run1.taskId)!
      expect(status1).toMatchObject({ total: 3, processed: 3, succeeded: 2, failed: 1, cancelled: 0 })
      expect(status1.failures.map(item => item.bookId)).toEqual([first.book.id])

      // 首本数据与文件完整保留；次本已删库但暂存待启动清理；末本彻底清干净
      expect(context.books.exists(first.book.id)).toBe(true)
      expect(await readFile(path.join(userData, 'books', first.book.id, 'content.txt'), 'utf8')).toBe('甲正文')
      expect(context.books.exists(second.book.id)).toBe(false)
      expect(await exists(secondStaging)).toBe(true)
      expect(context.books.exists(third.book.id)).toBe(false)
      expect(await exists(path.join(userData, 'books', third.book.id))).toBe(false)

      // 启动恢复幂等清理次本遗留暂存目录，不触碰首本
      expect(await recoverPurgeTrash(userData, context.books)).toEqual({ restored: 0, cleaned: 1, skipped: 0 })
      expect(await exists(secondStaging)).toBe(false)
      expect(await readFile(path.join(userData, 'books', first.book.id, 'content.txt'), 'utf8')).toBe('甲正文')

      // 解除故障后再次清空回收站，剩余首本彻底清空
      failFirst = false
      const run2 = emptyService.start()
      await new Promise<void>(resolve => {
        const unsub = coordinator.subscribe(snaps => {
          if (snaps.find(s => s.id === run2.taskId)?.finishedAt !== null) { unsub(); resolve() }
        })
      })
      expect(emptyService.getStatus(run2.taskId)).toMatchObject({ total: 1, processed: 1, succeeded: 1, failed: 0, cancelled: 0 })
      expect(context.libraryOrganization.trashPage({ cursor: null, pageSize: 10 }).items).toEqual([])
      expect(await readdir(path.join(userData, 'books'))).toEqual([])
      expect(await readdir(purgeService.trashRoot)).toEqual([])

      // 三本用户原文件始终一字未改
      for (const seeded of [first, second, third]) {
        expect(await readFile(seeded.sourcePath, 'utf8')).toBe(seeded.content)
      }
    } finally {
      await coordinator.beginShutdown()
    }
  })

  it('阶段 7：无有效 manifest 的损坏暂存目录被保守跳过，未提交有效暂存目录可正确移回', async () => {
    const seeded = await seedBookWithAssets(root, userData, context, importer, '启动恢复校验', '阶段七正文')
    const validStaging = path.join(purgeService.trashRoot, `${seeded.book.id}.${randomUUID()}.purging`)
    const corruptStaging = path.join(purgeService.trashRoot, `${randomUUID()}.${randomUUID()}.purging`)
    await mkdir(validStaging, { recursive: true })
    await mkdir(corruptStaging, { recursive: true })
    await writeFile(path.join(validStaging, PURGE_MANIFEST_FILE), JSON.stringify({
      schemaVersion: 1, bookId: seeded.book.id, deletedAt: seeded.deletedAt, coverFiles: [],
    }), 'utf8')
    await rename(path.join(userData, 'books', seeded.book.id), path.join(validStaging, 'book'))
    await writeFile(path.join(corruptStaging, PURGE_MANIFEST_FILE), '{not-valid-json', 'utf8')
    await writeFile(path.join(corruptStaging, 'mystery.bin'), 'keep', 'utf8')

    expect(await recoverPurgeTrash(userData, context.books)).toEqual({ restored: 1, cleaned: 0, skipped: 1 })
    expect(await exists(validStaging)).toBe(false)
    expect(await readFile(path.join(corruptStaging, 'mystery.bin'), 'utf8')).toBe('keep')
    expect(await readFile(path.join(userData, 'books', seeded.book.id, 'content.txt'), 'utf8')).toBe(seeded.content)
  })
})
