// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DatabaseConnection } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { BookImportService } from '../../src/main/services/book-import-service'
import { MAX_RECOVERY_SCAN_ENTRIES, recoverImports } from '../../src/main/services/import/recovery'
import { importCandidates } from '../../src/main/services/import/selection'
import { ImportWorkspace } from '../../src/main/services/import/workspace'
import { DEFAULT_LARGE_LIBRARY_SEED, generateSimulatedLibrary, seedLargeLibraryDatabase } from '../fixtures/large-library'

const workspaces: string[] = []

afterEach(async () => {
  while (workspaces.length) {
    await rm(workspaces.pop()!, { recursive: true, force: true })
  }
})

describe('Q24-02 大型书库中断批量导入后恢复并核对去重', () => {
  it('recoverImports 的扫描上限支持万本以上书库而不误报 RESOURCE_EXHAUSTED', () => {
    expect(MAX_RECOVERY_SCAN_ENTRIES).toBeGreaterThanOrEqual(50_000)
  })

  it('在千本模拟书库上中途取消批量导入并清理半导入残留，重启恢复后重试同批文件精确去重', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'congread-q24-import-'))
    workspaces.push(root)
    const userDataRaw = path.join(root, 'userData')
    const batchDirRaw = path.join(root, 'incoming')
    await mkdir(userDataRaw, { recursive: true })
    await mkdir(batchDirRaw, { recursive: true })
    const userData = await realpath(userDataRaw)
    const batchDir = await realpath(batchDirRaw)

    const connection = new DatabaseConnection(path.join(userData, 'library.sqlite'))
    connection.open()
    const context = createSqliteRepositoryContext(connection)
    try {
      const plan = generateSimulatedLibrary({ seed: DEFAULT_LARGE_LIBRARY_SEED, activeCount: 1_000, deletedCount: 10 })
      seedLargeLibraryDatabase(connection, plan)

      // 准备 60 个候选文件：50 本唯一新书 + 10 个与前 10 本内容完全相同的重复文件
      const candidates: Array<{ filePath: string; allowedRoot: string }> = []
      for (let i = 0; i < 50; i += 1) {
        const filePath = path.join(batchDir, `batch-book-${String(i + 1).padStart(2, '0')}.txt`)
        await writeFile(filePath, `第一章 批量样书${i + 1}\n\n这是第 ${i + 1} 本唯一批量测试书籍正文。\n`, 'utf8')
        candidates.push({ filePath, allowedRoot: batchDir })
      }
      for (let i = 0; i < 10; i += 1) {
        const filePath = path.join(batchDir, `batch-dup-${String(i + 1).padStart(2, '0')}.txt`)
        await writeFile(filePath, `第一章 批量样书${i + 1}\n\n这是第 ${i + 1} 本唯一批量测试书籍正文。\n`, 'utf8')
        candidates.push({ filePath, allowedRoot: batchDir })
      }

      const service = new BookImportService(userData, context.library)

      // 第一轮：批量导入，完成 16 个后触发中断取消
      const abortController = new AbortController()
      let seen = 0
      const firstRun = await importCandidates(service, candidates, {
        jobs: context.importJobs,
        signal: abortController.signal,
        onResult: () => {
          seen += 1
          if (seen === 16) abortController.abort()
        },
      })

      const firstSucceeded = firstRun.filter(item => item.ok).length
      const firstCancelled = firstRun.filter(item => !item.ok && item.error.code === 'CANCELLED').length
      expect(firstSucceeded, JSON.stringify(firstRun.slice(0, 3))).toBeGreaterThanOrEqual(15)
      expect(firstSucceeded).toBeLessThan(50)
      expect(firstCancelled).toBeGreaterThan(0)

      // 注入一处模拟异常崩溃遗留的未提交 .tmp 工作区与悬挂 running 导入任务，验证启动恢复
      const orphanId = randomUUID()
      const orphanWs = await ImportWorkspace.create(userData, orphanId, 'sqlite')
      await writeFile(path.join(orphanWs.temporaryDirectory, 'content.txt'), '残缺半导入文件', 'utf8')
      const stuckJob = context.importJobs.create([{ filePath: path.join(batchDir, 'batch-book-01.txt'), allowedRoot: batchDir }])
      context.importJobs.start(stuckJob.id, stuckJob.items[0]!)

      const recovered = await recoverImports(userData, context.library)
      expect(recovered).toEqual({ recovered: 0, cleaned: 1 })
      context.importJobs.recover()

      // 核对悬挂任务全部收敛且无残留 .tmp 目录
      const activeJobs = connection.run(db =>
        db.prepare("SELECT count(*) AS c FROM import_jobs WHERE state IN ('queued', 'running')").get() as { c: number },
      )
      expect(Number(activeJobs.c)).toBe(0)
      const bookDirs = await readdir(path.join(userData, 'books'))
      expect(bookDirs.some(name => name.endsWith('.tmp'))).toBe(false)

      // 第二轮：重新导入全部 60 个文件（含已导入、被取消和重复副本）
      const secondRun = await importCandidates(service, candidates, { jobs: context.importJobs })
      const secondSucceeded = secondRun.filter(item => item.ok).length
      const secondDuplicates = secondRun.filter(item => !item.ok && item.error.code === 'DUPLICATE_BOOK').length
      const secondFailed = secondRun.filter(item => !item.ok && item.error.code !== 'DUPLICATE_BOOK').length

      expect(secondFailed).toBe(0)
      expect(firstSucceeded + secondSucceeded).toBe(50)
      expect(secondDuplicates).toBe(60 - secondSucceeded)

      // 核对最终书库：精确 1,050 本活跃书、10 本回收站、零重复哈希、完整性 OK
      const stats = connection.run(db => ({
        active: Number((db.prepare('SELECT count(*) AS c FROM books WHERE deleted_at IS NULL').get() as { c: number }).c),
        deleted: Number((db.prepare('SELECT count(*) AS c FROM books WHERE deleted_at IS NOT NULL').get() as { c: number }).c),
        distinctHashes: Number((db.prepare('SELECT count(DISTINCT content_hash) AS c FROM books').get() as { c: number }).c),
        totalRows: Number((db.prepare('SELECT count(*) AS c FROM books').get() as { c: number }).c),
      }))
      expect(stats).toEqual({
        active: 1_050,
        deleted: 10,
        distinctHashes: 1_060,
        totalRows: 1_060,
      })
      expect(connection.run(db => db.prepare('PRAGMA integrity_check').all())).toEqual([{ integrity_check: 'ok' }])
    } finally {
      context.close()
    }
  })
})
