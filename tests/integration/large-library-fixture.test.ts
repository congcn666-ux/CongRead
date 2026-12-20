import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DatabaseConnection } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { DEFAULT_LARGE_LIBRARY_SEED, generateSimulatedLibrary, seedLargeLibraryDatabase } from '../fixtures/large-library'

const workspaces: string[] = []

function openTempContext() {
  const dir = mkdtempSync(path.join(tmpdir(), 'congread-q24-scale-'))
  workspaces.push(dir)
  const connection = new DatabaseConnection(path.join(dir, 'library.sqlite'))
  connection.open()
  const context = createSqliteRepositoryContext(connection)
  return { dir, connection, context }
}

afterEach(() => {
  while (workspaces.length) {
    rmSync(workspaces.pop()!, { recursive: true, force: true })
  }
})

describe('Q24-01 固定种子千本与万本模拟书库夹具与索引查询计划', () => {
  it('相同种子重复生成千本模拟书库得到完全一致的摘要与真值', () => {
    const planA = generateSimulatedLibrary({ seed: DEFAULT_LARGE_LIBRARY_SEED, activeCount: 1_000, deletedCount: 25 })
    const planB = generateSimulatedLibrary({ seed: DEFAULT_LARGE_LIBRARY_SEED, activeCount: 1_000, deletedCount: 25 })
    expect(planA.fingerprint).toBe(planB.fingerprint)
    expect(planA.books.map(b => [b.id, b.title, b.status, b.format, b.tagIds]))
      .toEqual(planB.books.map(b => [b.id, b.title, b.status, b.format, b.tagIds]))
    expect(planA.truth.byStatus.unread + planA.truth.byStatus.reading + planA.truth.byStatus.finished).toBe(1_000)
    expect(planA.truth.byFormat.txt + planA.truth.byFormat.epub + planA.truth.byFormat.pdf).toBe(1_000)
  })

  it.each([
    { label: '千本书库', activeCount: 1_000, deletedCount: 25 },
    { label: '万本书库', activeCount: 10_000, deletedCount: 50 },
  ])('$label 通过 SQLite 约束、完整性检查与查询计划索引审计', ({ activeCount, deletedCount }) => {
    const { connection, context } = openTempContext()
    try {
      const plan = generateSimulatedLibrary({ seed: DEFAULT_LARGE_LIBRARY_SEED, activeCount, deletedCount })
      const { elapsedMs } = seedLargeLibraryDatabase(connection, plan)
      expect(elapsedMs).toBeLessThan(10_000)

      const integrity = connection.run(db => db.prepare('PRAGMA integrity_check').all())
      expect(integrity).toEqual([{ integrity_check: 'ok' }])
      const fkErrors = connection.run(db => db.prepare('PRAGMA foreign_key_check').all())
      expect(fkErrors).toEqual([])

      // 核对表内统计与生成真值一致
      const counts = connection.run(db => ({
        active: Number((db.prepare('SELECT count(*) AS c FROM books WHERE deleted_at IS NULL').get() as { c: number }).c),
        deleted: Number((db.prepare('SELECT count(*) AS c FROM books WHERE deleted_at IS NOT NULL').get() as { c: number }).c),
        progress: Number((db.prepare('SELECT count(*) AS c FROM reading_progress').get() as { c: number }).c),
        tags: Number((db.prepare('SELECT count(*) AS c FROM tags').get() as { c: number }).c),
      }))
      expect(counts).toEqual({
        active: activeCount,
        deleted: deletedCount,
        progress: activeCount + deletedCount,
        tags: plan.tags.length,
      })

      // 检查关键查询计划：书架分页、回收站分页与最近阅读排序必须命中索引且无临时排序
      const shelfPlan = connection.run(db => db.prepare(`EXPLAIN QUERY PLAN
        SELECT b.id FROM books b LEFT JOIN reading_progress p ON p.book_id=b.id
        WHERE b.deleted_at IS NULL AND b.id > '' ORDER BY b.id LIMIT 101`).all()) as Array<{ detail: string }>
      expect(shelfPlan.some(row => row.detail.includes('books_deleted_id_idx')), JSON.stringify(shelfPlan)).toBe(true)
      expect(shelfPlan.some(row => row.detail.includes('USE TEMP B-TREE')), JSON.stringify(shelfPlan)).toBe(false)

      const trashPlan = connection.run(db => db.prepare(`EXPLAIN QUERY PLAN
        SELECT id, title, author, deleted_at FROM books
        WHERE deleted_at IS NOT NULL AND (deleted_at, id) < ('2026-12-31T00:00:00.000Z', 'z')
        ORDER BY deleted_at DESC, id DESC LIMIT 101`).all()) as Array<{ detail: string }>
      expect(trashPlan.some(row => row.detail.includes('books_deleted_id_idx')), JSON.stringify(trashPlan)).toBe(true)
      expect(trashPlan.some(row => row.detail.includes('USE TEMP B-TREE')), JSON.stringify(trashPlan)).toBe(false)

      const recentPlan = connection.run(db => db.prepare(`EXPLAIN QUERY PLAN
        SELECT b.id FROM books b WHERE b.deleted_at IS NULL
        ORDER BY b.last_read_at DESC, b.imported_at DESC, b.id LIMIT 100`).all()) as Array<{ detail: string }>
      expect(recentPlan.some(row => row.detail.includes('books_library_order_idx'))).toBe(true)
      expect(recentPlan.some(row => row.detail.includes('USE TEMP B-TREE'))).toBe(false)
    } finally {
      context.close()
    }
  })
})
