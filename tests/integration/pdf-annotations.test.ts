// @vitest-environment node
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DatabaseConnection } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { BookImportService } from '../../src/main/services/book-import-service'
import { BookmarkConflict } from '../../src/main/services/bookmark-excerpt'
import { createPdfLocator } from '../../src/shared/locator'
import { pdfFixture } from '../fixtures/pdf'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function setupPdfBook() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'congread-pdf-annotations-'))
  tempDirs.push(root)
  const userData = path.join(root, 'userData')
  await mkdir(userData, { recursive: true })
  const sourcePdf = path.join(root, 'sample-outline.pdf')
  await writeFile(sourcePdf, pdfFixture('outline'), 'utf8')

  const database = new DatabaseConnection(path.join(userData, 'congread.sqlite')).open()
  const context = createSqliteRepositoryContext(database)
  const importService = new BookImportService(userData, context.library)
  const book = await importService.import(sourcePdf)
  return { root, userData, sourcePdf, database, context, book }
}

describe('PDF 书签与批注 SQLite 持久化集成测试', () => {
  it('支持 PDF 书签创建、同位置幂等去重、列表读取和删除', async () => {
    const { userData, context, book, database } = await setupPdfBook()
    try {
      const locator = createPdfLocator(1, { y: 0.25 }, { exact: 'Page 2' })
      const first = await context.annotations.create(userData, {
        bookId: book.id,
        contentHash: book.contentHash,
        kind: 'bookmark',
        start: locator,
        end: null,
        quote: 'Page 2',
        note: null,
      }, () => undefined)
      expect(first.chapterTitle).toBe('第 2 页')
      expect(first.start).toEqual(locator)
      expect(first.quote).toBe('Page 2')

      // 相同页码与坐标的书签命中 SQLite 唯一索引，幂等返回原书签
      const duplicate = await context.annotations.create(userData, {
        bookId: book.id,
        contentHash: book.contentHash,
        kind: 'bookmark',
        start: locator,
        end: null,
        quote: 'Page 2',
        note: null,
      }, () => undefined)
      expect(duplicate.id).toBe(first.id)

      // 不同页码创建第二个书签
      const second = await context.annotations.create(userData, {
        bookId: book.id,
        contentHash: book.contentHash,
        kind: 'bookmark',
        start: createPdfLocator(2),
        end: null,
        quote: 'Page 3',
        note: null,
      }, () => undefined)
      expect(second.id).not.toBe(first.id)
      expect(second.chapterTitle).toBe('第 3 页')

      const listed = await context.annotations.list({ bookId: book.id, cursor: null, pageSize: 10 })
      expect(listed.items).toHaveLength(2)
      expect(listed.items.map(item => item.id).sort()).toEqual([first.id, second.id].sort())

      expect(context.annotations.deleteBookmark({ bookId: book.id, annotationId: first.id })).toBe(true)
      const afterDelete = await context.annotations.list({ bookId: book.id, cursor: null, pageSize: 10 })
      expect(afterDelete.items.map(item => item.id)).toEqual([second.id])
    } finally {
      database.close()
    }
  })

  it('支持按页码与按归一化选区保存批注、编辑并发校验、删除与有序导出', async () => {
    const { userData, context, book, database } = await setupPdfBook()
    try {
      const highlight = await context.annotations.create(userData, {
        bookId: book.id,
        contentHash: book.contentHash,
        kind: 'highlight',
        start: createPdfLocator(1, { x: 0.12, y: 0.42 }, { exact: 'Page 2' }),
        end: createPdfLocator(1, { x: 0.48, y: 0.46 }),
        quote: 'Page 2',
        note: null,
      }, () => undefined)
      expect(highlight.chapterTitle).toBe('第 2 页')

      const pageNote = await context.annotations.create(userData, {
        bookId: book.id,
        contentHash: book.contentHash,
        kind: 'note',
        start: createPdfLocator(0),
        end: createPdfLocator(0),
        quote: 'Page 1',
        note: '第一页整页笔记',
      }, () => undefined)
      expect(pageNote.chapterTitle).toBe('第 1 页')

      // 列表读取两项批注
      const page = await context.annotations.listMarks({ bookId: book.id, cursor: null, pageSize: 10 })
      expect(page.items).toHaveLength(2)

      // 编辑高亮为笔记并校验乐观并发冲突
      const updated = context.annotations.update({
        bookId: book.id,
        annotationId: highlight.id,
        kind: 'note',
        note: '补充第 2 页批注',
        expectedUpdatedAt: highlight.updatedAt,
      })
      expect(updated.kind).toBe('note')
      expect(updated.note).toBe('补充第 2 页批注')

      expect(() => context.annotations.update({
        bookId: book.id,
        annotationId: highlight.id,
        kind: 'underline',
        note: null,
        expectedUpdatedAt: highlight.updatedAt,
      })).toThrow(BookmarkConflict)

      // 导出按页码与坐标升序排列
      const exported = context.annotations.exportBook(book.id)
      expect(exported.entries.map(entry => [entry.chapter, entry.quote, entry.note])).toEqual([
        ['第 1 页', 'Page 1', '第一页整页笔记'],
        ['第 2 页', 'Page 2', '补充第 2 页批注'],
      ])

      // 版本哈希过期时拒绝写入
      await expect(context.annotations.create(userData, {
        bookId: book.id,
        contentHash: 'f'.repeat(64),
        kind: 'underline',
        start: createPdfLocator(0),
        end: createPdfLocator(0),
        quote: 'Page 1',
        note: null,
      }, () => undefined)).rejects.toBeInstanceOf(BookmarkConflict)

      // 删除批注
      expect(context.annotations.deleteMark({
        bookId: book.id,
        annotationId: updated.id,
        expectedUpdatedAt: updated.updatedAt,
      })).toBe(true)
      const remaining = await context.annotations.listMarks({ bookId: book.id, cursor: null, pageSize: 10 })
      expect(remaining.items.map(item => item.id)).toEqual([pageNote.id])
    } finally {
      database.close()
    }
  })
})
