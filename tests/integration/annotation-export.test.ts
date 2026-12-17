// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { serializeMarkdown } from '../../src/main/services/export/markdown'
import { serializeText } from '../../src/main/services/export/text'
import { writeExport } from '../../src/main/services/export/write'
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

it.each(['md', 'txt'])('从 SQLite 到 %s 文件保留孤立批注与特殊字符，发布中止不改变目标或事实', async format => {
  const quote = '正文😀 & <标签>'
  const note = '第一行\n# 标题\n![图](file:///private)'
  const { book, create } = await importBook('孤立摘录', quote)
  const mark = await create('note', quote, note)
  const sql = database.connection.database
  sql.prepare('UPDATE annotations SET orphaned=1 WHERE id=?').run(mark.id)
  const rows = () => sql.prepare('SELECT * FROM annotations WHERE book_id=?').all(book.id)
  const before = rows()
  const snapshot = db.annotations.exportBook(book.id)
  const text = format === 'md' ? serializeMarkdown(snapshot) : serializeText(snapshot)
  const output = await mkdtemp(path.join(tmpdir(), 'congread-export-test-'))
  const target = path.join(output, '摘录.' + format)
  try {
    await writeFile(target, '原内容')
    let checks = 0
    await expect(writeExport(database.directory, target, text, () => {
      if (++checks === 2) throw new Error('中止发布')
    })).rejects.toThrow('中止发布')
    expect(rows()).toEqual(before)
    expect(await readFile(target, 'utf8')).toBe('原内容')
    await writeExport(database.directory, target, text, () => {})
    const saved = await readFile(target, 'utf8')
    expect(saved).toContain('孤立摘录')
    expect(saved).toContain('未知作者')
    expect(saved).toContain('未分章')
    expect(saved).toContain(now)
    if (format === 'md') {
      expect(saved).toContain('## 孤立摘录 · 未分章')
      expect(saved).toContain('> 正文😀 \\& \\<标签\\>')
      expect(saved).toContain('> \\# 标题')
      expect(saved).not.toContain('![图]')
    } else {
      expect(saved).toContain('笔记（孤立摘录）')
      expect(saved).toContain(quote)
      expect(saved).toContain(note.replaceAll('\n', '\r\n  '))
    }
    expect(saved).not.toContain(book.id)
    expect(saved).not.toContain(database.directory)
    expect(await readdir(output)).toEqual([path.basename(target)])
    expect(rows()).toEqual(before)
  } finally { await rm(output, { recursive: true, force: true }) }
})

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
