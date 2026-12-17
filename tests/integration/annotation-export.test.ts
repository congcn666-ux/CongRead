// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { createTestDatabase } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { BookImportService } from '../../src/main/services/book-import-service'
import { analyzeTxtChapters } from '../../src/main/services/chapters/outline'
import type { AnnotationKind } from '../../src/shared/ipc'
import { createTxtLocator } from '../../src/shared/locator'

const now = '2026-12-17T01:00:00.000Z'
let database: ReturnType<typeof createTestDatabase>
let db: ReturnType<typeof createSqliteRepositoryContext>

beforeEach(() => {
  database = createTestDatabase()
  db = createSqliteRepositoryContext(database.connection, () => now)
})
afterEach(() => database.dispose())

async function importBook(title: string, body: string) {
  const file = path.join(database.directory, `${title}.txt`)
  await writeFile(file, body)
  const book = await new BookImportService(database.directory, db.library).import(file)
  const create = (kind: AnnotationKind, selectedText: string, note: string | null = null) => {
    const offset = body.indexOf(selectedText)
    return db.annotations.create(database.directory, {
      bookId: book.id,
      contentHash: book.contentHash,
      kind,
      start: createTxtLocator(offset, body.length),
      end: kind === 'bookmark' ? null : createTxtLocator(offset + selectedText.length, body.length),
      quote: kind === 'bookmark' ? null : selectedText,
      note,
    }, () => {})
  }
  return { book, create }
}

it('单书导出按正文和类型排序，最后保留孤立笔记及其原章节和摘录', async () => {
  const body = '第一章 旅程\n遗落的文字。晨光😀照进山谷。\n\n第二章 归途\n晚霞'
  const { book, create } = await importBook('远行', body)
  const sql = database.connection.database
  sql.prepare('UPDATE books SET author = ? WHERE id = ?').run('作者甲', book.id)
  db.chapters.replace({
    bookId: book.id,
    contentHash: book.contentHash,
    generation: randomUUID(),
    expectedGeneration: null,
    outline: analyzeTxtChapters(body),
  })

  await create('highlight', '晚霞')
  const note = await create('note', '晨光😀', '旧笔记')
  await create('underline', '晨光😀')
  await create('highlight', '晨光😀')
  await create('bookmark', '晨光😀')
  const orphan = await create('note', '遗落的文字', '原笔记\n保留第二行')
  const edited = db.annotations.update({
    bookId: book.id,
    annotationId: note.id,
    expectedUpdatedAt: note.updatedAt,
    kind: 'note',
    note: '新笔记',
  })
  sql.prepare('UPDATE annotations SET orphaned = 1, chapter_id = NULL WHERE id = ?').run(orphan.id)

  const chapter = '第一章 旅程'
  const active = { chapter, note: null, createdAt: now, updatedAt: now, orphaned: false }
  sql.exec('PRAGMA query_only = ON')
  try {
    expect(db.annotations.exportBook(book.id)).toEqual({
      title: '远行',
      author: '作者甲',
      entries: [
        { ...active, kind: 'bookmark', quote: body.slice(body.indexOf('晨光')) },
        { ...active, kind: 'highlight', quote: '晨光😀' },
        { ...active, kind: 'underline', quote: '晨光😀' },
        { ...active, kind: 'note', quote: '晨光😀', note: '新笔记', updatedAt: edited.updatedAt },
        { ...active, kind: 'highlight', chapter: '第二章 归途', quote: '晚霞' },
        { ...active, kind: 'note', quote: '遗落的文字', note: '原笔记\n保留第二行', orphaned: true },
      ],
    })
  } finally {
    sql.exec('PRAGMA query_only = OFF')
  }
})

it('缺失作者和章节时保留空字段，未作批注的书不会导出其他书的记录', async () => {
  const annotated = await importBook('无章节', '一段没有章节的正文。')
  const empty = await importBook('无批注', '另一本书。')
  await annotated.create('underline', '没有章节')

  expect(db.annotations.exportBook(annotated.book.id)).toEqual({
    title: '无章节',
    author: null,
    entries: [{
      kind: 'underline',
      chapter: null,
      quote: '没有章节',
      note: null,
      createdAt: now,
      updatedAt: now,
      orphaned: false,
    }],
  })
  expect(db.annotations.exportBook(empty.book.id)).toEqual({ title: '无批注', author: null, entries: [] })
})
