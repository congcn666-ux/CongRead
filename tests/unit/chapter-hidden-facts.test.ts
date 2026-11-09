// @vitest-environment node
import { createHash, randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { createTestDatabase, DatabaseConnection, StorageError } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { MAX_HIDDEN_CHAPTER_CHOICES } from '../../src/main/db/chapter-hidden-facts'
import { SqliteChaptersRepository, type HiddenChapterPageRequest } from '../../src/main/db/chapters-repository'
import { analyzeTxtChapters } from '../../src/main/services/chapters/outline'
import type { Book } from '../../src/shared/models'

const now = '2026-11-09T00:00:00.000Z'
const text = '第一卷 起点\n\n第一章 初见\n正文😀\n\n第二章 后续\n尾声'
const fixtures: ReturnType<typeof createTestDatabase>[] = []
afterEach(() => { for (const fixture of fixtures.splice(0)) fixture.dispose() })
async function setup(content = text) {
  const fixture = createTestDatabase(); fixtures.push(fixture)
  const context = createSqliteRepositoryContext(fixture.connection, () => now)
  const book: Book = { id: 'book-1', title: '隐藏样本', originalFileName: '样本.txt', originalPath: 'Z:\\synthetic\\样本.txt', sourceEncoding: 'utf-8',
    contentHash: createHash('sha256').update(content).digest('hex'), contentLength: content.length, importedAt: now,
    lastReadAt: null, progress: { anchorOffset: 0, percentage: 0, updatedAt: null } }
  await context.library.add(book)
  const outline = analyzeTxtChapters(content)
  const replace = (next = outline, contentHash = book.contentHash) => context.chapters.replace({ bookId: book.id, contentHash,
    expectedGeneration: context.chapters.getSnapshot(book.id).analysis?.generation ?? null, generation: randomUUID(), outline: next })
  replace()
  const all = () => context.chapters.getPage(book.id, { afterOrder: null, limit: 128, includeHidden: true,
    expectedGeneration: context.chapters.getSnapshot(book.id).analysis?.generation ?? null }).items
  const input = () => ({ bookId: book.id, contentHash: book.contentHash,
    expectedGeneration: context.chapters.getSnapshot(book.id).analysis?.generation ?? null,
    expectedRevision: context.chapters.getHiddenSnapshot(book.id).revision })
  const hide = (id = all()[1].id) => context.chapters.hideChapter({ ...input(), chapterId: id })
  const restore = (offset: number) => context.chapters.restoreHiddenChapter({ ...input(), startOffset: offset })
  const page = (extra: Partial<HiddenChapterPageRequest> = {}) => context.chapters.getHiddenPage(book.id, {
    contentHash: book.contentHash, expectedRevision: context.chapters.getHiddenSnapshot(book.id).revision,
    expectedGeneration: context.chapters.getSnapshot(book.id).analysis?.generation ?? null, afterOffset: null, limit: 128, ...extra })
  const db = fixture.connection.database
  const data = () => Object.fromEntries(['books', 'reading_progress', 'chapters', 'chapter_analyses', 'chapter_hidden_choices', 'chapter_hidden_state']
    .map((table) => [table, db.prepare(`SELECT * FROM ${table}`).all()]))
  return { fixture, context, book, outline, replace, all, input, hide, restore, page, db, data }
}

describe('独立章节隐藏事实', () => {
  it('规则移除→真实重开→再次识别保留隐藏；恢复后重建不重新隐藏', async () => {
    const f = await setup(), target = f.all()[1]
    f.hide(); expect(f.page().items[0]).toMatchObject({ title: target.title, start: target.start })
    f.replace({ ...f.outline, chapters: [] })
    expect(f.all()).toEqual([])
    expect(f.page().items).toHaveLength(1)
    f.context.close()
    const connection = new DatabaseConnection(f.fixture.connection.filename).open()
    try {
      const current = createSqliteRepositoryContext(connection, () => now), repo = current.chapters
      const replace = () => repo.replace({ bookId: f.book.id, contentHash: f.book.contentHash, outline: f.outline,
        expectedGeneration: repo.getSnapshot(f.book.id).analysis!.generation, generation: randomUUID() })
      replace()
      let generation = repo.getSnapshot(f.book.id).analysis!.generation
      expect(repo.getPage(f.book.id, { expectedGeneration: generation, includeHidden: true, afterOrder: null, limit: 128 }).items[1].hidden).toBe(true)
      repo.restoreHiddenChapter({ bookId: f.book.id, contentHash: f.book.contentHash, startOffset: target.start.offset,
        expectedRevision: repo.getHiddenSnapshot(f.book.id).revision, expectedGeneration: generation })
      replace(); generation = repo.getSnapshot(f.book.id).analysis!.generation
      expect(repo.getPage(f.book.id, { expectedGeneration: generation, includeHidden: true, afterOrder: null, limit: 128 }).items[1].hidden).toBe(false)
      expect(repo.getHiddenSnapshot(f.book.id)).toMatchObject({ totalChoices: 0, revision: 2 })
    } finally { connection.close() }
  })

  it('恢复暂未识别项只删除选择，不制造目录；其后再识别可见', async () => {
    const f = await setup(), target = f.all()[1]
    f.hide(); f.replace({ ...f.outline, chapters: [] })
    f.restore(target.start.offset)
    expect(f.all()).toEqual([])
    f.replace(); expect(f.all()[1].hidden).toBe(false)
  })

  it('改名/移除父卷/排序/规则变化保留位置选择和原始标题快照；隐藏父卷不隐藏子章', async () => {
    const f = await setup(), volume = f.all()[0], child = f.all()[1]
    f.hide(volume.id)
    expect(f.all().map((row) => row.hidden)).toEqual([true, false, false])
    f.hide(child.id)
    const next = { ...f.outline, ruleVersion: 2, chapters: f.outline.chapters.slice(1).map((row, order) => ({
      ...row, order, title: row.title + '改名', level: 0 as const, parentOrder: null,
    })) }
    f.replace(next)
    expect(f.all()[0]).toMatchObject({ id: child.id, hidden: true, parentId: null, title: child.title + '改名' })
    expect(f.page().items.map((row) => row.title)).toEqual([volume.title, child.title])
  })

  it('SQL只改投影不会变为用户事实，重建从权威选择修复投影', async () => {
    const f = await setup()
    f.db.exec('UPDATE chapters SET hidden = 1')
    f.replace()
    expect(f.all().every((row) => !row.hidden)).toBe(true)
    expect(f.page().items).toEqual([])
  })

  it('已有选择与当前正文长度不符时拒绝hide，事实及投影保持不变', async () => {
    const f = await setup()
    f.hide()
    f.db.exec('DROP TRIGGER chapter_hidden_immutable')
    f.db.prepare('UPDATE chapter_hidden_choices SET content_length = ?').run(text.length + 1)
    const before = f.data()
    expect(() => f.hide()).toThrow(StorageError)
    expect(f.data()).toEqual(before)
  })

  it('无事实恢复仍修复当前隐藏投影，重复恢复不制造事实或递增代次', async () => {
    const f = await setup(), target = f.all()[1]
    f.db.prepare('UPDATE chapters SET hidden = 1 WHERE id = ?').run(target.id)
    expect(f.restore(target.start.offset)).toEqual({ revision: 0, totalChoices: 0 })
    expect(f.all()[1].hidden).toBe(false)
    expect(f.page().items).toEqual([])
    const after = f.data()
    expect(f.restore(target.start.offset)).toEqual({ revision: 0, totalChoices: 0 })
    expect(f.data()).toEqual(after)
  })

  it('无事实恢复的投影写失败也回滚，移除故障后能真正恢复可见', async () => {
    const f = await setup(), target = f.all()[1]
    f.db.prepare('UPDATE chapters SET hidden = 1 WHERE id = ?').run(target.id)
    f.db.exec("CREATE TRIGGER fail_projection BEFORE UPDATE ON chapters BEGIN SELECT RAISE(ABORT, 'fault'); END")
    const before = f.data()
    expect(() => f.restore(target.start.offset)).toThrow()
    expect(f.data()).toEqual(before)
    f.db.exec('DROP TRIGGER fail_projection')
    expect(f.restore(target.start.offset)).toEqual({ revision: 0, totalChoices: 0 })
    expect(f.all()[1].hidden).toBe(false)
  })

  it('已有隐藏事实的长度虽自洽但与当前正文不符时拒绝hide，全部事实保持不变', async () => {
    const f = await setup(), target = f.all()[1]
    f.hide()
    const choice = f.page().items[0]
    f.db.prepare('DELETE FROM chapter_hidden_choices WHERE book_id = ?').run(f.book.id)
    f.db.prepare(`INSERT INTO chapter_hidden_choices
      (book_id, locator_format, content_hash, content_length, start_offset, title, created_at)
      VALUES (?, 'txt', ?, ?, ?, ?, ?)`)
      .run(f.book.id, f.book.contentHash, f.book.contentLength + 1, choice.start.offset, choice.title, now)
    f.db.prepare('UPDATE chapters SET hidden = 0 WHERE id = ?').run(target.id)
    const before = f.data()
    expect(() => f.hide(target.id)).toThrow()
    expect(f.data()).toEqual(before)
  })

  it('无独立事实的恢复也修复当前投影，并保持事实代次不变及重复恢复幂等', async () => {
    const f = await setup(), target = f.all()[1]
    f.db.prepare('UPDATE chapters SET hidden = 1 WHERE id = ?').run(target.id)
    expect(f.restore(target.start.offset)).toEqual({ revision: 0, totalChoices: 0 })
    expect(f.all().map((row) => row.hidden)).toEqual([false, false, false])
    expect(f.page().items).toEqual([])
    const before = f.data()
    expect(f.restore(target.start.offset)).toEqual({ revision: 0, totalChoices: 0 })
    expect(f.data()).toEqual(before)
  })

  it('无独立事实恢复的投影写故障明确失败，不返回成功且仍隐藏', async () => {
    const f = await setup(), target = f.all()[1]
    f.db.prepare('UPDATE chapters SET hidden = 1 WHERE id = ?').run(target.id)
    const before = f.data()
    f.db.exec("CREATE TRIGGER fail_visibility BEFORE UPDATE ON chapters BEGIN SELECT RAISE(ABORT, 'fault'); END")
    expect(() => f.restore(target.start.offset)).toThrow()
    expect(f.data()).toEqual(before)
    f.db.exec('DROP TRIGGER fail_visibility')
    expect(f.restore(target.start.offset)).toEqual({ revision: 0, totalChoices: 0 })
    expect(f.all()[1].hidden).toBe(false)
  })

  it('正文hash和其他书不串用，旧hash选择休眠并在原hash恢复时生效', async () => {
    const f = await setup()
    f.hide()
    const other = { ...f.book, id: 'book-2', contentHash: 'b'.repeat(64) }
    await f.context.library.add(other)
    f.context.chapters.replace({ bookId: other.id, contentHash: other.contentHash, outline: f.outline, expectedGeneration: null, generation: randomUUID() })
    expect(f.context.chapters.getHiddenSnapshot(other.id).totalChoices).toBe(0)
    f.db.prepare('UPDATE books SET content_hash = ? WHERE id = ?').run('c'.repeat(64), f.book.id)
    f.replace(f.outline, 'c'.repeat(64))
    expect(f.all()[1].hidden).toBe(false)
    expect(f.context.chapters.getHiddenSnapshot(f.book.id)).toMatchObject({ totalChoices: 1, matchingChoices: 0 })
    f.db.prepare('UPDATE books SET content_hash = ? WHERE id = ?').run(f.book.contentHash, f.book.id)
    f.replace(); expect(f.all()[1].hidden).toBe(true)
  })

  it('最后一个选择删除仍保留单调代次，hide/restore/hide拒绝ABA旧请求与旧分页', async () => {
    const f = await setup(), old = f.input(), target = f.all()[1]
    expect(f.hide()).toEqual({ revision: 1, totalChoices: 1 })
    const hidden = f.input()
    expect(f.restore(target.start.offset)).toEqual({ revision: 2, totalChoices: 0 })
    expect(f.hide()).toEqual({ revision: 3, totalChoices: 1 })
    expect(() => f.context.chapters.hideChapter({ ...old, chapterId: target.id })).toThrow()
    expect(() => f.context.chapters.restoreHiddenChapter({ ...hidden, startOffset: target.start.offset })).toThrow()
    expect(() => f.page({ expectedRevision: 1 })).toThrow()
    f.replace()
    expect(() => f.page({ expectedGeneration: hidden.expectedGeneration })).toThrow()
  })

  it('只取128项有界分页，跨页完整无漏重且全部返回值冻结', async () => {
    const f = await setup('第1章\n\n'.repeat(300))
    for (let afterOrder: number | null = null;;) {
      const rows = f.context.chapters.getPage(f.book.id, { afterOrder, includeHidden: true, limit: 128,
        expectedGeneration: f.input().expectedGeneration })
      for (const row of rows.items) f.hide(row.id)
      if (rows.nextOrder === null) break
      afterOrder = rows.nextOrder
    }
    const offsets: number[] = []
    let afterOffset: number | null = null
    do {
      const page = f.page({ afterOffset })
      expect(page.items.length).toBeLessThanOrEqual(128)
      expect(Object.isFrozen(page)).toBe(true); expect(Object.isFrozen(page.items)).toBe(true)
      expect(page.items.every((row) => Object.isFrozen(row) && Object.isFrozen(row.start))).toBe(true)
      offsets.push(...page.items.map((row) => row.start.offset)); afterOffset = page.nextOffset
    } while (afterOffset !== null)
    expect(offsets).toEqual(f.outline.chapters.map((row) => row.start.offset))
    expect(() => f.page({ limit: 129 })).toThrow()
  })

  it('每书跨历史hash十万项容量明确拒绝，已有选择和代次不变', async () => {
    const f = await setup()
    f.db.prepare(`WITH RECURSIVE positions(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM positions WHERE n+1 < ?)
      INSERT INTO chapter_hidden_choices(book_id, locator_format, content_hash, content_length, start_offset, title, created_at)
      SELECT ?, 'txt', ?, 100001, n, '历史隐藏', ? FROM positions`).run(MAX_HIDDEN_CHAPTER_CHOICES, f.book.id, 'd'.repeat(64), now)
    const before = f.context.chapters.getHiddenSnapshot(f.book.id)
    expect(before).toMatchObject({ totalChoices: 100000, matchingChoices: 0, revision: 100000 })
    expect(() => f.hide()).toThrow('隐藏记录已达每书十万项上限')
    expect(f.context.chapters.getHiddenSnapshot(f.book.id)).toEqual(before)
    expect(f.all()[1].hidden).toBe(false)
  }, 15000)

  it('软删除拒绝hide/restore并保留选择，永久删除级联清理且不伤其他书', async () => {
    const f = await setup(), target = f.all()[1]
    f.hide()
    const other = { ...f.book, id: 'book-2', contentHash: 'e'.repeat(64) }
    await f.context.library.add(other)
    const analysis = f.context.chapters.replace({ bookId: other.id, contentHash: other.contentHash,
      expectedGeneration: null, generation: randomUUID(), outline: f.outline })
    const otherTarget = f.context.chapters.getPage(other.id, { afterOrder: null, includeHidden: true, limit: 128,
      expectedGeneration: analysis.generation }).items[1]
    f.context.chapters.hideChapter({ bookId: other.id, contentHash: other.contentHash, chapterId: otherTarget.id,
      expectedGeneration: analysis.generation, expectedRevision: 0 })
    await f.context.books.softDelete(f.book.id)
    const before = f.data()
    expect(() => f.hide(target.id)).toThrow()
    expect(() => f.restore(target.start.offset)).toThrow()
    expect(f.data()).toEqual(before)
    await f.context.books.restoreDeleted(f.book.id)
    expect(f.page().items).toHaveLength(1)
    await f.context.books.permanentlyDelete(f.book.id)
    expect(f.db.prepare('SELECT book_id FROM chapter_hidden_choices').all()).toEqual([{ book_id: other.id }])
    expect(f.db.prepare('SELECT book_id FROM chapter_hidden_state').all()).toEqual([{ book_id: other.id }])
  })

  it.each(['fact', 'projection', 'revision'] as const)('hide的%s写故障整体回滚，不留半份事实/投影/代次', async (stage) => {
    const f = await setup(), before = f.data()
    const [table, operation] = stage === 'fact' ? ['chapter_hidden_choices', 'INSERT']
      : stage === 'projection' ? ['chapters', 'UPDATE'] : ['chapter_hidden_state', 'INSERT']
    f.db.exec(`CREATE TRIGGER fail_visibility BEFORE ${operation} ON ${table} BEGIN SELECT RAISE(ABORT, 'fault'); END`)
    expect(() => f.hide()).toThrow(); expect(f.data()).toEqual(before)
    f.db.exec('DROP TRIGGER fail_visibility'); expect(f.hide().totalChoices).toBe(1)
  })

  it.each(['fact', 'projection', 'revision'] as const)('restore的%s写故障整体回滚，修复后可恢复', async (stage) => {
    const f = await setup(), target = f.all()[1]
    f.hide(); const before = f.data()
    const [table, operation] = stage === 'fact' ? ['chapter_hidden_choices', 'DELETE']
      : stage === 'projection' ? ['chapters', 'UPDATE'] : ['chapter_hidden_state', 'UPDATE']
    f.db.exec(`CREATE TRIGGER fail_visibility BEFORE ${operation} ON ${table} BEGIN SELECT RAISE(ABORT, 'fault'); END`)
    expect(() => f.restore(target.start.offset)).toThrow(); expect(f.data()).toEqual(before)
    f.db.exec('DROP TRIGGER fail_visibility'); expect(f.restore(target.start.offset)).toEqual({ totalChoices: 0, revision: 2 })
    expect(f.all()[1].hidden).toBe(false)
  })

  it('双连接代次变化拒绝旧写；事务内guard可读当前完整事实且拒绝异步/抛错，不嵌套事务', async () => {
    const f = await setup(), target = f.all()[1], old = f.input()
    const connection = new DatabaseConnection(f.fixture.connection.filename).open()
    try {
      const other = new SqliteChaptersRepository(connection, () => now)
      other.hideChapter({ ...old, chapterId: target.id })
      expect(() => f.context.chapters.hideChapter({ ...old, chapterId: target.id })).toThrow()
      const before = f.data()
      const input = { ...f.input(), startOffset: target.start.offset }
      expect(() => f.context.chapters.restoreHiddenChapter(input, (current) => {
        expect(f.db.isTransaction).toBe(true)
        expect(current.book.bookId).toBe(f.book.id); expect(current.items).toHaveLength(3)
        expect(current.hidden.revision).toBe(1); throw new Error('conflict')
      })).toThrow()
      expect(() => f.context.chapters.restoreHiddenChapter(input, async () => undefined)).toThrow()
      expect(f.data()).toEqual(before)
    } finally { connection.close() }
  })

  it('修订达到安全整数上限时拒绝继续写，事实/投影/代次整体不变', async () => {
    const f = await setup(), target = f.all()[1]
    f.hide()
    f.db.prepare('UPDATE chapter_hidden_state SET revision = ?').run(Number.MAX_SAFE_INTEGER)
    const before = f.data()
    expect(() => f.restore(target.start.offset)).toThrow()
    expect(f.data()).toEqual(before)
  })

  it('严格拒绝无效分页和写入字段/类型、跨书章节及Promise探针，不改变数据', async () => {
    const f = await setup(), target = f.all()[1], before = f.data()
    for (const extra of [{ expectedRevision: -1 }, { expectedRevision: Number.MAX_SAFE_INTEGER + 1 },
      { expectedGeneration: 'bad' }, { contentHash: 'bad' }, { secret: true }]) {
      expect(() => f.context.chapters.hideChapter({ ...f.input(), chapterId: target.id, ...extra } as never)).toThrow()
    }
    for (const extra of [{ limit: 0 }, { limit: 129 }, { afterOffset: -1 }, { afterOffset: 2 ** 40 }, { secret: true }]) {
      expect(() => f.page(extra as never)).toThrow()
    }
    expect(() => f.context.chapters.hideChapter({ ...f.input(), chapterId: 'chapter-from-another-book' })).toThrow()
    expect(() => f.context.chapters.hideChapter({ ...f.input(), chapterId: target.id }, (() => Promise.resolve()) as never)).toThrow()
    expect(f.data()).toEqual(before)
  })
})
