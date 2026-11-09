// @vitest-environment node
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { createTestDatabase, DatabaseConnection } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { createTxtChapterId, MAX_CHAPTER_PAGE_SIZE, type ChapterPageRequest } from '../../src/main/db/chapters-repository'
import { analyzeTxtChapters } from '../../src/main/services/chapters/outline'
import type { Book } from '../../src/shared/models'
import { CHAPTER_CORPUS } from '../fixtures/chapters/corpus'

const now = '2026-10-12T00:00:00.000Z'
const gen1 = '11111111-1111-4111-8111-111111111111', gen2 = '22222222-2222-4222-8222-222222222222'
const gen3 = '33333333-3333-4333-8333-333333333333'
const text = '第一卷 起点\n\n第一章 初见\n正文😀\n\n第二章 后续\n尾声'
const fixtures: ReturnType<typeof createTestDatabase>[] = []
afterEach(() => { for (const fixture of fixtures.splice(0)) fixture.dispose() })
async function setup(content = text, id = 'book-1') {
  const fixture = createTestDatabase(); fixtures.push(fixture)
  const context = createSqliteRepositoryContext(fixture.connection, () => now)
  const book: Book = { id, title: '自建目录样本', originalFileName: '样本.txt', originalPath: 'Z:\\synthetic-fixture\\样本.txt', sourceEncoding: 'utf-8',
    contentHash: createHash('sha256').update(content).digest('hex'), contentLength: content.length, importedAt: now,
    lastReadAt: null, progress: { anchorOffset: 0, percentage: 0, updatedAt: null } }
  await context.library.add(book)
  const outline = analyzeTxtChapters(content)
  const replace = (generation = gen1, expectedGeneration: string | null = null, next = outline) => context.chapters.replace({
    bookId: id, contentHash: book.contentHash, generation, expectedGeneration, outline: next,
  })
  const page = (request: Partial<ChapterPageRequest> = {}) => context.chapters.getPage(id, {
    afterOrder: null, limit: MAX_CHAPTER_PAGE_SIZE, includeHidden: true,
    expectedGeneration: context.chapters.getSnapshot(id).analysis?.generation ?? null, ...request,
  })
  const data = () => Object.fromEntries(['books', 'reading_progress', 'reader_settings', 'chapters', 'annotations', 'chapter_analyses']
    .map((table) => [table, fixture.connection.database.prepare(`SELECT * FROM ${table}`).all()]))
  return { fixture, db: fixture.connection.database, context, book, outline, replace, page, data }
}
function bookmark(db: ReturnType<typeof createTestDatabase>['connection']['database'], id: string, bookId: string, chapterId: string, offset: number) {
  db.prepare(`INSERT INTO annotations (id, book_id, kind, chapter_id, locator_schema_version, locator_format,
    start_locator_json, created_at, updated_at) VALUES (?, ?, 'bookmark', ?, 1, 'txt', ?, ?, ?)`)
    .run(id, bookId, chapterId, JSON.stringify({ schemaVersion: 1, format: 'txt', offset }), now, now)
}

describe('F01-05B 章节 Repository', () => {
  it('区分未分析与已完成空目录，状态/目录/Locator 深冻结且真实重开保留', async () => {
    const { context, book, fixture, replace, page } = await setup('仅正文😀，没有标题。')
    expect(context.chapters.getSnapshot(book.id)).toMatchObject({ state: 'unanalysed', analysis: null })
    expect(page()).toEqual({ generation: null, items: [], nextOrder: null })
    const state = replace()
    expect(state).toMatchObject({ generation: gen1, chapterCount: 0, ruleVersion: 1, contentLength: book.contentLength })
    expect(context.chapters.getSnapshot(book.id)).toMatchObject({ state: 'ready', analysis: state })
    expect(Object.isFrozen(context.chapters.getSnapshot(book.id))).toBe(true)
    expect(Object.isFrozen(state)).toBe(true)
    expect(page()).toEqual({ generation: gen1, items: [], nextOrder: null })
    context.close()
    const reopened = new DatabaseConnection(fixture.connection.filename).open()
    try {
      const current = createSqliteRepositoryContext(reopened)
      expect(current.chapters.getSnapshot(book.id).analysis).toEqual(state)
    } finally { reopened.close() }
  })

  it('全部人工样本的真实分析结果可事务写入并按源顺序/层级/范围读回', async () => {
    for (const sample of CHAPTER_CORPUS) {
      const { replace, page, book, outline } = await setup(sample.lines.join('\n'))
      expect(replace().chapterCount).toBe(outline.chapters.length)
      const result = page()
      expect(result.items.map(({ title, order, level, start, end, parentId }) => ({ title, order, level, start, end, parentId })))
        .toEqual(outline.chapters.map((entry) => ({ title: entry.title, order: entry.order, level: entry.level, start: entry.start,
          end: entry.end, parentId: entry.parentOrder === null ? null : result.items[entry.parentOrder].id })))
      for (const entry of result.items) {
        expect(entry.id).toBe(createTxtChapterId(book.id, book.contentHash, entry.start.offset))
        expect(Object.isFrozen(entry)).toBe(true)
        expect(Object.isFrozen(entry.start)).toBe(true)
        expect(Object.isFrozen(entry.end)).toBe(true)
      }
      expect(Object.isFrozen(result.items)).toBe(true)
    }
  })

  it('书籍/正文/起点决定稳定身份，不依赖名称、规则版本、父级或排序', () => {
    const a = createTxtChapterId('book-1', 'a'.repeat(64), 12)
    expect(a).toMatch(/^chapter:[0-9a-f]{64}$/)
    expect(createTxtChapterId('book-1', 'a'.repeat(64), 12)).toBe(a)
    expect(createTxtChapterId('book-2', 'a'.repeat(64), 12)).not.toBe(a)
    expect(createTxtChapterId('book-1', 'b'.repeat(64), 12)).not.toBe(a)
    expect(createTxtChapterId('book-1', 'a'.repeat(64), 13)).not.toBe(a)
  })

  it('分页有界、无漏重，隐藏项可过滤，游标绑定分析代次', async () => {
    const content = Array.from({ length: 300 }, (_, i) => `第${i + 1}章 分页\n\n正文\n\n`).join('')
    const { replace, page, db, outline } = await setup(content)
    replace()
    db.prepare('UPDATE chapters SET hidden = 1 WHERE sort_order % 7 = 0').run()
    for (const includeHidden of [true, false]) {
      const orders: number[] = []
      let afterOrder: number | null = null
      do {
        const result = page({ limit: 17, afterOrder, includeHidden })
        expect(result.items.length).toBeLessThanOrEqual(17)
        orders.push(...result.items.map((entry) => entry.order))
        afterOrder = result.nextOrder
      } while (afterOrder !== null)
      expect(orders).toEqual(outline.chapters.map((entry) => entry.order).filter((order) => includeHidden || order % 7 !== 0))
    }
    replace(gen2, gen1)
    expect(() => page({ afterOrder: 16, expectedGeneration: gen1 })).toThrowError(expect.objectContaining({ code: 'STORAGE_FAILED' }))
  })

  it('移除父卷并重新分层/改名/排序，保留同一章节引用和隐藏标记；只移除过时关系', async () => {
    const { replace, page, db, outline, data, context, book } = await setup()
    replace()
    const original = page().items, volume = original[0], child = original[1]
    bookmark(db, 'child-mark', 'book-1', child.id, child.start.offset)
    bookmark(db, 'volume-mark', 'book-1', volume.id, 0)
    context.chapters.hideChapter({ bookId: book.id, contentHash: book.contentHash, chapterId: child.id,
      expectedRevision: 0, expectedGeneration: gen1 })
    const beforeBook = data().books, beforeProgress = data().reading_progress
    const next = { ...outline, ruleVersion: 2, chapters: outline.chapters.slice(1).map((entry, order) => ({
      ...entry, title: order === 0 ? '第一章 改名' : entry.title, order, level: 0 as const, parentOrder: null,
    })) }
    replace(gen2, gen1, next)
    const current = page().items
    expect(current[0]).toMatchObject({ id: child.id, title: '第一章 改名', parentId: null, order: 0, level: 0, hidden: true, ruleVersion: 2 })
    expect(db.prepare('SELECT chapter_id, chapter_title FROM annotations WHERE id = ?').get('child-mark')).toEqual({ chapter_id: child.id, chapter_title: null })
    expect(db.prepare('SELECT chapter_id, chapter_title FROM annotations WHERE id = ?').get('volume-mark')).toEqual({ chapter_id: null, chapter_title: volume.title })
    expect(db.prepare('SELECT count(*) AS n FROM annotations').get()?.n).toBe(2)
    expect(data().books).toEqual(beforeBook)
    expect(data().reading_progress).toEqual(beforeProgress)
  })

  it('空目录替换与另一书隔离；批注仍存在并保留已删除标题的显示快照', async () => {
    const { context, book, replace, page, db, outline } = await setup()
    replace()
    const chapter = page().items[1]
    bookmark(db, 'mark', book.id, chapter.id, chapter.start.offset)
    const other = { ...book, id: 'book-2', contentHash: 'b'.repeat(64) }
    await context.library.add(other)
    context.chapters.replace({ bookId: other.id, contentHash: other.contentHash, outline, generation: gen1, expectedGeneration: null })
    const others = db.prepare("SELECT * FROM chapters WHERE book_id = 'book-2'").all()
    replace(gen2, gen1, { ...outline, chapters: [] })
    expect(page().items).toEqual([])
    expect(context.chapters.getSnapshot(book.id)).toMatchObject({ state: 'ready', analysis: { chapterCount: 0, generation: gen2 } })
    expect(db.prepare("SELECT * FROM chapters WHERE book_id = 'book-2'").all()).toEqual(others)
    expect(db.prepare('SELECT chapter_id, chapter_title FROM annotations WHERE id = ?').get('mark')).toEqual({ chapter_id: null, chapter_title: chapter.title })
  })

  it.each(['chapter-upsert', 'analysis-state'])('%s 中途失败回滚目录、原代次、隐藏和批注引用', async (stage) => {
    const { replace, page, db, outline, data } = await setup()
    replace()
    bookmark(db, 'mark', 'book-1', page().items[1].id, page().items[1].start.offset)
    db.exec('UPDATE chapters SET hidden = 1 WHERE sort_order = 1')
    const before = data()
    if (stage === 'chapter-upsert') db.exec("CREATE TRIGGER fail_chapter BEFORE INSERT ON chapters WHEN NEW.sort_order = 1 BEGIN SELECT RAISE(ABORT, 'fault'); END")
    else db.exec("CREATE TRIGGER fail_analysis BEFORE UPDATE ON chapter_analyses BEGIN SELECT RAISE(ABORT, 'fault'); END")
    const next = stage === 'chapter-upsert' ? { ...outline, chapters: outline.chapters.map((entry) => ({ ...entry, title: entry.title + '改' })) }
      : { ...outline, chapters: [] }
    expect(() => replace(gen2, gen1, next)).toThrow()
    expect(data()).toEqual(before)
    db.exec(`DROP TRIGGER ${stage === 'chapter-upsert' ? 'fail_chapter' : 'fail_analysis'}`)
    expect(replace(gen2, gen1, next).generation).toBe(gen2)
  })

  it('首次分析在完成状态写入时失败，不留下半份章节或伪完成记录，随后可重试', async () => {
    const { replace, db, data, context, book } = await setup()
    const before = data()
    db.exec("CREATE TRIGGER fail_initial BEFORE INSERT ON chapter_analyses BEGIN SELECT RAISE(ABORT, 'fault'); END")
    expect(() => replace()).toThrow()
    expect(data()).toEqual(before)
    expect(context.chapters.getSnapshot(book.id)).toMatchObject({ state: 'unanalysed', analysis: null })
    db.exec('DROP TRIGGER fail_initial')
    expect(replace().generation).toBe(gen1)
  })

  it.each([1, 2])('事务内第 %i 次来源能力复核失败时整份目录与关联回滚', async (failAt) => {
    const { context, book, outline, replace, page, db, data } = await setup()
    replace()
    bookmark(db, 'source-mark', book.id, page().items[1].id, page().items[1].start.offset)
    db.exec('UPDATE chapters SET hidden = 1 WHERE sort_order = 1')
    const before = data()
    const input = { bookId: book.id, contentHash: book.contentHash, expectedGeneration: gen1, generation: gen2,
      outline: { ...outline, chapters: outline.chapters.map((entry) => ({ ...entry, title: entry.title + '重建' })) } }
    let checks = 0
    expect(() => context.chapters.replace(input, () => { if (++checks === failAt) throw new Error('source changed') }))
      .toThrowError(expect.objectContaining({ code: 'STORAGE_FAILED' }))
    expect(checks).toBe(failAt)
    expect(data()).toEqual(before)
    expect(context.chapters.replace(input, () => { checks++ }).generation).toBe(gen2)
    expect(checks).toBe(failAt + 2)
  })

  it('拒绝异步来源能力探针，不在未完成复核时发布章节', async () => {
    const { context, book, outline, data } = await setup()
    const before = data()
    expect(() => context.chapters.replace({ bookId: book.id, contentHash: book.contentHash, expectedGeneration: null,
      generation: gen1, outline }, async () => undefined)).toThrowError(expect.objectContaining({ code: 'INVALID_REQUEST' }))
    expect(data()).toEqual(before)
  })

  it('第二个真实数据库连接提交新代次后，旧连接仍须从事务内事实拒绝迟到结果', async () => {
    const { replace, fixture, book, outline, data } = await setup()
    replace()
    const otherConnection = new DatabaseConnection(fixture.connection.filename).open()
    try {
      const other = createSqliteRepositoryContext(otherConnection, () => now)
      const captured = other.chapters.getSnapshot(book.id).analysis!.generation
      replace(gen2, gen1)
      const before = data()
      expect(() => other.chapters.replace({ bookId: book.id, contentHash: book.contentHash, outline,
        generation: gen3, expectedGeneration: captured })).toThrow()
      expect(data()).toEqual(before)
    } finally { otherConnection.close() }
  })

  it('实际 20,000 项上限整份提交并能重建，首尾分页不截断或溢出排序位移', async () => {
    const content = '第1章\n\n'.repeat(20000)
    const { replace, page, context, book } = await setup(content)
    expect(replace().chapterCount).toBe(20000)
    expect(page().items).toHaveLength(128)
    expect(page({ afterOrder: 19998 }).items.map((entry) => entry.order)).toEqual([19999])
    expect(replace(gen2, gen1).chapterCount).toBe(20000)
    expect(context.chapters.getSnapshot(book.id)).toMatchObject({ state: 'ready', analysis: { generation: gen2, chapterCount: 20000 } })
    expect(page({ afterOrder: 19999 }).items).toEqual([])
  })

  it('先完成的新代次阻止旧任务迟到覆盖，规则不能降级', async () => {
    const { replace, data, outline } = await setup()
    replace(gen2)
    const before = data()
    expect(() => replace(gen1)).toThrow()
    expect(data()).toEqual(before)
    replace(gen3, gen2, { ...outline, ruleVersion: 2 })
    const latest = data()
    expect(() => replace(gen1, gen3, outline)).toThrow()
    expect(data()).toEqual(latest)
    expect(() => replace(gen3, gen3)).toThrowError(expect.objectContaining({ code: 'INVALID_REQUEST' }))
  })

  it.each(['hash', 'length', 'soft-delete', 'hard-delete', 'format'])('书籍 %s 已变更时拒绝旧结果，不改写既有事实', async (kind) => {
    const { replace, db, data } = await setup()
    if (kind === 'hash') db.prepare('UPDATE books SET content_hash = ?').run('f'.repeat(64))
    if (kind === 'length') db.exec('UPDATE books SET content_length = content_length + 1')
    if (kind === 'soft-delete') db.prepare('UPDATE books SET deleted_at = ?').run(now)
    if (kind === 'hard-delete') db.exec('DELETE FROM books')
    if (kind === 'format') { db.exec('DELETE FROM reading_progress'); db.exec("UPDATE books SET format = 'pdf'") }
    const before = data()
    expect(() => replace()).toThrowError(expect.objectContaining({ code: kind === 'hard-delete' ? 'BOOK_NOT_FOUND' : 'STORAGE_FAILED' }))
    expect(data()).toEqual(before)
  })

  it('正文变化后状态过期且不返回旧偏移，但旧目录保留等待新分析成功', async () => {
    const { replace, page, db, context, book } = await setup()
    replace()
    const chapters = db.prepare('SELECT * FROM chapters').all()
    db.prepare('UPDATE books SET content_hash = ?, content_length = 1').run('f'.repeat(64))
    expect(context.chapters.getSnapshot(book.id).state).toBe('stale')
    expect(page()).toEqual({ generation: gen1, items: [], nextOrder: null })
    expect(db.prepare('SELECT * FROM chapters').all()).toEqual(chapters)
    context.chapters.replace({ bookId: book.id, contentHash: 'f'.repeat(64), generation: gen2, expectedGeneration: gen1,
      outline: { ruleVersion: 1, contentLength: 1, chapters: [] } })
    expect(context.chapters.getSnapshot(book.id).state).toBe('ready')
  })

  it('即使预先存在另一书盗用的生成 ID，也不得更新或删除那本书', async () => {
    const { context, db, book, outline, replace, data } = await setup()
    await context.library.add({ ...book, id: 'book-2', contentHash: 'b'.repeat(64) })
    db.prepare(`INSERT INTO chapters (id, book_id, title, level, sort_order, locator_schema_version,
      locator_format, start_locator_json, end_locator_json, rule_version) VALUES (?, 'book-2', '保留', 0, 0, 1, 'txt', ?, ?, 1)`)
      .run(createTxtChapterId(book.id, book.contentHash, 0), JSON.stringify(outline.chapters[0].start), JSON.stringify(outline.chapters[0].end))
    const before = data()
    expect(() => replace()).toThrow()
    expect(data()).toEqual(before)
  })

  it.each(['out-of-bounds', 'oversized-locator', 'wrong-id', 'count', 'timestamp', 'generation', 'rule'])('存储 %s 损坏时明确失败，不返回伪正常/截断目录', async (kind) => {
    const { replace, db, context, book } = await setup()
    replace()
    if (kind === 'out-of-bounds') db.prepare('UPDATE chapters SET end_locator_json = ? WHERE sort_order = 1').run(JSON.stringify({ schemaVersion: 1, format: 'txt', offset: book.contentLength + 1 }))
    if (kind === 'oversized-locator') db.prepare('UPDATE chapters SET start_locator_json = ? WHERE sort_order = 1').run(JSON.stringify({ schemaVersion: 1, format: 'txt', offset: 1, quote: { exact: '私'.repeat(5000) } }))
    if (kind === 'wrong-id') db.exec("UPDATE chapters SET id = 'unknown' WHERE sort_order = 1")
    if (kind === 'count') db.exec('UPDATE chapter_analyses SET chapter_count = 0')
    if (kind === 'timestamp') db.exec("UPDATE chapter_analyses SET updated_at = '2026-99-99T00:00:00.000Z'")
    if (kind === 'generation') db.exec("UPDATE chapter_analyses SET generation = '11111111-1111-1111-1111-111111111111'")
    if (kind === 'rule') db.exec('UPDATE chapter_analyses SET rule_version = 9999999999')
    const before = db.prepare('SELECT * FROM chapters').all()
    expect(() => context.chapters.getPage(book.id, { afterOrder: null, limit: 128, includeHidden: true, expectedGeneration: gen1 })).toThrow()
    expect(db.prepare('SELECT * FROM chapters').all()).toEqual(before)
    if (['count', 'timestamp', 'generation', 'rule'].includes(kind)) expect(() => context.chapters.getSnapshot(book.id)).toThrow()
  })

  it('拒绝越界分页、非法标识、隐式类型和未知字段，输入校验失败不写库', async () => {
    const { replace, page, context, book, outline, data } = await setup()
    replace()
    const before = data()
    for (const request of [{ limit: 0 }, { limit: 129 }, { limit: 1.5 }, { afterOrder: -1 }, { afterOrder: 20000 },
      { afterOrder: '0' }, { includeHidden: 1 }, { expectedGeneration: 'bad' }, { secret: true }]) {
      expect(() => page(request as Partial<ChapterPageRequest>)).toThrowError(expect.objectContaining({ code: 'INVALID_REQUEST' }))
    }
    for (const bookId of ['', '../book', 'a'.repeat(129), 'b\0ok', 'book-1\n', 'book-1\u2028']) {
      expect(() => context.chapters.getSnapshot(bookId)).toThrow()
      expect(() => createTxtChapterId(bookId, book.contentHash, 0)).toThrow()
    }
    expect(() => context.chapters.replace({ bookId: book.id, contentHash: book.contentHash, generation: 'bad', expectedGeneration: gen1, outline })).toThrow()
    expect(() => context.chapters.replace({ bookId: book.id, contentHash: book.contentHash, generation: gen2 + '\n', expectedGeneration: gen1, outline }))
      .toThrowError(expect.objectContaining({ code: 'INVALID_REQUEST' }))
    expect(() => context.chapters.replace({ bookId: book.id, contentHash: book.contentHash + '\n', generation: gen2, expectedGeneration: gen1, outline }))
      .toThrowError(expect.objectContaining({ code: 'INVALID_REQUEST' }))
    expect(() => createTxtChapterId(book.id, book.contentHash + '\n', 0)).toThrow()
    expect(() => context.chapters.replace({ bookId: book.id, contentHash: book.contentHash, generation: gen2, expectedGeneration: gen1,
      outline: { ...outline, chapters: outline.chapters.map((entry) => ({ ...entry, end: { ...entry.start } })) } })).toThrow()
    expect(data()).toEqual(before)
  })
})
