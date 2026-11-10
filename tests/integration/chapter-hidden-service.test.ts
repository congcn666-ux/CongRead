// @vitest-environment node
import { createHash, randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChapterHideRequest } from '../../src/shared/chapters/contracts'
import type { Book } from '../../src/shared/models'
import { createTestDatabase, DatabaseConnection } from '../../src/main/db/connection'
import { SqliteChaptersRepository } from '../../src/main/db/chapters-repository'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { ChapterNavigation } from '../../src/main/services/chapters/navigation'
import { analyzeTxtChapters } from '../../src/main/services/chapters/outline'
import { AppError } from '../../src/main/services/errors'
import { createChapterSearchSourceReader } from '../../src/main/services/search/chapter-source-reader'
import { TaskCoordinator } from '../../src/main/services/tasks/coordinator'

const now = '2026-11-10T00:00:00.000Z'
const text = '序言😀\n\n第一卷 起点\n\n第一章 初见\n正文😀\n\n第二章 后续\n尾声'
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const request = (bookId: string) => ({ schemaVersion: 1 as const, bookId })
const fixtures: ReturnType<typeof createTestDatabase>[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const fixture of fixtures.splice(0)) fixture.dispose()
})

async function setup(content = text) {
  const fixture = createTestDatabase(); fixtures.push(fixture)
  const context = createSqliteRepositoryContext(fixture.connection, () => now)
  const tasks = new TaskCoordinator({ now: () => now })
  const library = { getSearchSnapshot: vi.fn(async () => { throw new Error('禁止读取正文或走 Legacy 路径') }) }
  const committed = vi.fn<(bookId: string) => void>()
  const navigation = new ChapterNavigation(library, tasks, context.chapters, committed)
  const add = async (body = content) => {
    const book: Book = { id: randomUUID(), title: '隐藏服务样本', originalFileName: '样本.txt',
      originalPath: 'Z:\\synthetic-never-created\\样本.txt', sourceEncoding: 'utf-8', contentHash: hash(body),
      contentLength: body.length, importedAt: now, lastReadAt: null,
      progress: { anchorOffset: 0, percentage: 0, updatedAt: null } }
    await context.library.add(book)
    return book
  }
  const replace = (book: Book, outline = analyzeTxtChapters(content)) => context.chapters.replace({
    bookId: book.id, contentHash: book.contentHash, outline, generation: randomUUID(),
    expectedGeneration: context.chapters.getSnapshot(book.id).analysis?.generation ?? null,
  })
  const ready = async (bookId: string) => {
    const { facts } = await navigation.status(request(bookId))
    if (facts.state !== 'ready') throw new Error(`Expected ready, got ${facts.state}`)
    return facts
  }
  const visible = async (bookId: string) => {
    const { revision } = await ready(bookId)
    return navigation.page({ ...request(bookId), revision, cursor: null, pageSize: 128 })
  }
  const hideRequest = async (book: Book, chapterId: string): Promise<ChapterHideRequest> => ({ ...request(book.id),
    contentHash: book.contentHash, chapterId, revision: (await ready(book.id)).revision,
    hiddenRevision: (await navigation.hiddenStatus(request(book.id))).revision,
  })
  const hide = async (book: Book, chapterId: string) => navigation.hide(await hideRequest(book, chapterId))
  const restoreRequest = async (book: Book, startOffset: number) => ({ ...request(book.id), startOffset,
    revision: (await navigation.hiddenStatus(request(book.id))).revision })
  const restore = async (book: Book, startOffset: number) => navigation.restore(await restoreRequest(book, startOffset))
  const hiddenPage = (bookId: string, revision: string, cursor: string | null = null) =>
    navigation.hiddenPage({ ...request(bookId), revision, cursor, pageSize: 128 })
  const db = fixture.connection.database
  const data = () => Object.fromEntries(['books', 'reading_progress', 'chapters', 'chapter_analyses', 'chapter_hidden_choices', 'chapter_hidden_state']
    .map((table) => [table, db.prepare(`SELECT * FROM ${table}`).all()]))
  const book = await add(); replace(book)
  return { fixture, context, tasks, library, committed, navigation, add, replace, ready, visible,
    hideRequest, hide, restoreRequest, restore, hiddenPage, db, data, book }
}

describe('SQLite 章节隐藏 Main 服务', () => {
  it('隐藏父卷只移除父卷，提交后可观察独立选择；恢复保持正文、书籍和阅读锚点', async () => {
    const f = await setup(), original = await f.visible(f.book.id), volume = original.items[0]
    await f.context.library.updateProgress(f.book.id, 11)
    const preserved = f.data()
    const initial = await f.navigation.hiddenStatus(request(f.book.id))
    expect(initial).toEqual({ ...request(f.book.id), contentHash: f.book.contentHash, contentLength: text.length,
      revision: expect.stringMatching(/^[0-9a-f]{64}$/), count: 0 })
    await expect(f.hide(f.book, volume.id)).resolves.toEqual({ ...request(f.book.id), accepted: true })
    const hidden = await f.navigation.hiddenStatus(request(f.book.id))
    expect(hidden.count).toBe(1); expect(hidden.revision).not.toBe(initial.revision)
    expect((await f.visible(f.book.id)).items.map((item) => item.id)).toEqual(original.items.slice(1).map((item) => item.id))
    expect(await f.hiddenPage(f.book.id, hidden.revision)).toEqual({ ...request(f.book.id), revision: hidden.revision,
      items: [{ startOffset: volume.start.offset, title: volume.title, recognized: true }], nextCursor: null })
    await expect(f.restore(f.book, volume.start.offset)).resolves.toEqual({ ...request(f.book.id), accepted: true })
    expect(await f.visible(f.book.id)).toEqual(original)
    expect(f.data().books).toEqual(preserved.books)
    expect(f.data().reading_progress).toEqual(preserved.reading_progress)
    expect(f.library.getSearchSnapshot).not.toHaveBeenCalled()
    expect(f.committed.mock.calls).toEqual([[f.book.id], [f.book.id]])
  })

  it('hide→restore 后可见 token 完全相同，旧 hide 仍因独立修订拒绝 ABA 重放', async () => {
    const f = await setup(), original = await f.visible(f.book.id), target = original.items[1]
    const old = await f.hideRequest(f.book, target.id)
    await f.navigation.hide(old)
    await f.restore(f.book, target.start.offset)
    expect((await f.ready(f.book.id)).revision).toBe(old.revision)
    expect((await f.navigation.hiddenStatus(request(f.book.id))).revision).not.toBe(old.hiddenRevision)
    const before = f.data()
    await expect(f.navigation.hide(old)).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(f.data()).toEqual(before); expect(f.committed).toHaveBeenCalledTimes(2)
  })

  it('hide→restore→hide 后同一 offset 的旧 restore 和旧隐藏页均拒绝', async () => {
    const f = await setup(), target = (await f.visible(f.book.id)).items[1]
    await f.hide(f.book, target.id)
    const old = await f.restoreRequest(f.book, target.start.offset)
    await f.navigation.restore(old); await f.hide(f.book, target.id)
    const before = f.data()
    await expect(f.navigation.restore(old)).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(f.hiddenPage(f.book.id, old.revision)).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(f.data()).toEqual(before)
  })

  it('可见 token 与独立隐藏 token 不能互换，跨书/hash/章节 ID 均拒绝且不写入', async () => {
    const f = await setup(), target = (await f.visible(f.book.id)).items[1], other = await f.add(text.replace('尾声', '终章'))
    f.replace(other)
    const old = await f.hideRequest(f.book, target.id), otherTarget = (await f.visible(other.id)).items[1]
    const before = f.data()
    for (const changes of [{ contentHash: hash('不同正文') }, { chapterId: otherTarget.id }, { bookId: other.id },
      { revision: old.hiddenRevision }, { hiddenRevision: old.revision }]) {
      await expect(f.navigation.hide({ ...old, ...changes })).rejects.toMatchObject({ code: 'CONFLICT' })
    }
    await expect(f.hiddenPage(other.id, old.hiddenRevision)).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(f.data()).toEqual(before); expect(f.committed).not.toHaveBeenCalled()
    await f.navigation.hide(old)
    const restore = await f.restoreRequest(f.book, target.start.offset), after = f.data()
    await expect(f.navigation.restore({ ...restore, bookId: other.id })).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(f.navigation.restore({ ...restore, revision: (await f.ready(f.book.id)).revision })).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(f.data()).toEqual(after)
  })

  it('恢复不存在的 offset、正文末尾和超正文定位均拒绝，不制造隐藏选择或章节', async () => {
    const f = await setup(), target = (await f.visible(f.book.id)).items[1]
    await f.hide(f.book, target.id)
    const old = await f.restoreRequest(f.book, target.start.offset), before = f.data()
    await expect(f.navigation.restore({ ...old, startOffset: target.start.offset + 1 })).rejects.toMatchObject({ code: 'CONFLICT' })
    for (const startOffset of [text.length, text.length + 1]) {
      await expect(f.navigation.restore({ ...old, startOffset })).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    }
    expect(f.data()).toEqual(before)
  })

  it.each(['missing', 'deleted', 'epub', 'legacy'] as const)('%s 书籍拒绝隐藏/恢复/隐藏分页，不通知搜索', async (kind) => {
    const f = await setup(), target = (await f.visible(f.book.id)).items[1]
    const hide = await f.hideRequest(f.book, target.id), restore = await f.restoreRequest(f.book, target.start.offset)
    let navigation = f.navigation, bookId = f.book.id
    if (kind === 'missing') bookId = 'missing'
    if (kind === 'deleted') await f.context.library.remove(bookId)
    if (kind === 'epub') {
      f.db.prepare('DELETE FROM chapter_analyses WHERE book_id = ?').run(bookId)
      f.db.prepare('DELETE FROM chapters WHERE book_id = ?').run(bookId)
      f.db.prepare('DELETE FROM reading_progress WHERE book_id = ?').run(bookId)
      f.db.prepare("UPDATE books SET format = 'epub' WHERE id = ?").run(bookId)
    }
    if (kind === 'legacy') {
      const snapshot = await f.context.library.getSearchSnapshot(bookId)
      navigation = new ChapterNavigation({ getSearchSnapshot: vi.fn(async () => snapshot) }, f.tasks, undefined, f.committed)
    }
    const code = kind === 'missing' || kind === 'deleted' ? 'BOOK_NOT_FOUND' : 'UNSUPPORTED_FORMAT'
    const before = f.data()
    await expect(navigation.hiddenStatus(request(bookId))).rejects.toMatchObject({ code })
    await expect(navigation.hiddenPage({ ...request(bookId), revision: restore.revision, cursor: null, pageSize: 128 })).rejects.toMatchObject({ code })
    await expect(navigation.hide({ ...hide, bookId })).rejects.toMatchObject({ code })
    await expect(navigation.restore({ ...restore, bookId })).rejects.toMatchObject({ code })
    expect(f.data()).toEqual(before); expect(f.committed).not.toHaveBeenCalled()
  })

  it('300 条独立选择按128分页，无漏重；不存在/末尾/跨书/旧修订游标均拒绝', async () => {
    const content = Array.from({ length: 300 }, (_, index) => `第${index + 1}章 分页\n\n正文\n\n`).join('')
    const f = await setup(content), outline = analyzeTxtChapters(content)
    // 用真实事实写入口准备300个选择，公共服务负责分页和修订校验。
    for (const entry of outline.chapters) {
      const snapshot = f.context.chapters.getHiddenSnapshot(f.book.id)
      const row = f.context.chapters.getPage(f.book.id, { afterOrder: entry.order - 1 < 0 ? null : entry.order - 1,
        limit: 1, includeHidden: true, expectedGeneration: snapshot.book.analysis!.generation }).items[0]
      f.context.chapters.hideChapter({ bookId: f.book.id, contentHash: f.book.contentHash, chapterId: row.id,
        expectedRevision: snapshot.revision, expectedGeneration: snapshot.book.analysis!.generation })
    }
    const status = await f.navigation.hiddenStatus(request(f.book.id)), first = await f.hiddenPage(f.book.id, status.revision)
    const second = await f.hiddenPage(f.book.id, status.revision, first.nextCursor)
    const last = await f.hiddenPage(f.book.id, status.revision, second.nextCursor)
    expect([first.items.length, second.items.length, last.items.length]).toEqual([128, 128, 44])
    expect(last.nextCursor).toBeNull()
    expect([...first.items, ...second.items, ...last.items].map((item) => item.startOffset)).toEqual(outline.chapters.map((item) => item.start.offset))
    expect([...first.items, ...second.items, ...last.items].every((item) => item.recognized)).toBe(true)
    for (const cursor of [`${status.revision}:1`, `${status.revision}:${last.items.at(-1)!.startOffset}`]) {
      await expect(f.hiddenPage(f.book.id, status.revision, cursor)).rejects.toMatchObject({ code: 'CONFLICT' })
    }
    const otherContent = content + '尾', other = await f.add(otherContent); f.replace(other, analyzeTxtChapters(otherContent))
    await expect(f.hiddenPage(other.id, (await f.navigation.hiddenStatus(request(other.id))).revision, first.nextCursor))
      .rejects.toMatchObject({ code: 'CONFLICT' })
    await f.restore(f.book, first.items[0].startOffset)
    await expect(f.hiddenPage(f.book.id, status.revision, first.nextCursor)).rejects.toMatchObject({ code: 'CONFLICT' })
    const current = await f.navigation.hiddenStatus(request(f.book.id))
    await expect(f.hiddenPage(f.book.id, current.revision, first.nextCursor)).rejects.toMatchObject({ code: 'CONFLICT' })
  })

  it('规则暂未识别的历史选择 recognized=false，恢复只删选择；可见 token 不变而隐藏 token 改变', async () => {
    const f = await setup(), target = (await f.visible(f.book.id)).items[1]
    await f.hide(f.book, target.id)
    f.replace(f.book, { ...analyzeTxtChapters(text), chapters: [] })
    const visible = await f.ready(f.book.id), hidden = await f.navigation.hiddenStatus(request(f.book.id))
    expect((await f.hiddenPage(f.book.id, hidden.revision)).items).toEqual([
      { startOffset: target.start.offset, title: target.title, recognized: false },
    ])
    await f.restore(f.book, target.start.offset)
    expect(await f.ready(f.book.id)).toEqual(visible)
    const restored = await f.navigation.hiddenStatus(request(f.book.id))
    expect(restored.count).toBe(0); expect(restored.revision).not.toBe(hidden.revision)
    expect(f.db.prepare('SELECT id FROM chapters WHERE book_id = ?').all(f.book.id)).toEqual([])
    f.replace(f.book)
    expect((await f.visible(f.book.id)).items.some((item) => item.id === target.id)).toBe(true)
  })

  it.each(['state', 'rule', 'analysis-hash', 'analysis-length', 'analysis-time'] as const)(
    '同 generation 的 %s 变化使旧隐藏 token、页和恢复请求失效', async (change) => {
      const f = await setup(), target = (await f.visible(f.book.id)).items[1]
      await f.hide(f.book, target.id)
      const old = await f.restoreRequest(f.book, target.start.offset), generation = f.context.chapters.getSnapshot(f.book.id).analysis!.generation
      if (change === 'state') f.db.prepare('UPDATE books SET content_length = content_length + 1 WHERE id = ?').run(f.book.id)
      if (change === 'rule') {
        f.db.prepare('UPDATE chapter_analyses SET rule_version = rule_version + 1 WHERE book_id = ?').run(f.book.id)
        f.db.prepare('UPDATE chapters SET rule_version = rule_version + 1 WHERE book_id = ?').run(f.book.id)
      }
      if (change === 'analysis-hash') f.db.prepare('UPDATE chapter_analyses SET content_hash = ? WHERE book_id = ?').run(hash('stale analysis'), f.book.id)
      if (change === 'analysis-length') f.db.prepare('UPDATE chapter_analyses SET content_length = content_length + 1 WHERE book_id = ?').run(f.book.id)
      if (change === 'analysis-time') f.db.prepare('UPDATE chapter_analyses SET updated_at = ? WHERE book_id = ?').run('2026-11-10T00:00:01.000Z', f.book.id)
      expect(f.context.chapters.getSnapshot(f.book.id).analysis!.generation).toBe(generation)
      const current = await f.navigation.hiddenStatus(request(f.book.id)), before = f.data()
      expect(current.revision).not.toBe(old.revision)
      await expect(f.hiddenPage(f.book.id, old.revision)).rejects.toMatchObject({ code: 'CONFLICT' })
      await expect(f.navigation.restore(old)).rejects.toMatchObject({ code: 'CONFLICT' })
      expect(f.data()).toEqual(before)
    },
  )

  it.each(['hide', 'restore'] as const)('%s guard 在 BEGIN IMMEDIATE 真正取得写锁后执行，通知在 commit 后', async (operation) => {
    const f = await setup(), target = (await f.visible(f.book.id)).items[1]
    if (operation === 'restore') await f.hide(f.book, target.id)
    f.committed.mockClear()
    const external = new DatabaseConnection(f.fixture.connection.filename, 0).open()
    const phases: boolean[] = []
    try {
      const guard = () => {
        phases.push(f.db.isTransaction)
        if (f.db.isTransaction) {
          expect(() => external.database.exec('BEGIN IMMEDIATE')).toThrow()
          expect(external.database.isTransaction).toBe(false)
        }
      }
      f.committed.mockImplementation((bookId) => {
        expect(bookId).toBe(f.book.id); expect(f.db.isTransaction).toBe(false)
        external.database.exec('BEGIN IMMEDIATE'); external.database.exec('ROLLBACK')
        const count = external.database.prepare('SELECT count(*) AS n FROM chapter_hidden_choices WHERE book_id = ?').get(bookId)?.n
        expect(count).toBe(operation === 'hide' ? 1 : 0)
      })
      const pending = operation === 'hide' ? f.navigation.hide(await f.hideRequest(f.book, target.id), guard)
        : f.navigation.restore(await f.restoreRequest(f.book, target.start.offset), guard)
      await expect(pending).resolves.toEqual({ ...request(f.book.id), accepted: true })
      expect(phases).toContain(true); expect(f.committed).toHaveBeenCalledOnce()
      expect(f.committed.mock.results.map((result) => result.type)).toEqual(['return'])
    } finally { if (external.database.isTransaction) external.database.exec('ROLLBACK'); external.close() }
  })

  it.each(['hide', 'restore'] as const)('%s 事务 guard 撤销或抛错均回滚且不发通知', async (operation) => {
    const f = await setup(), target = (await f.visible(f.book.id)).items[1]
    if (operation === 'restore') await f.hide(f.book, target.id)
    f.committed.mockClear()
    for (const cause of [new AppError('CANCELLED', '已撤销'), new Error('guard failure')]) {
      const before = f.data(), phases: boolean[] = []
      const guard = () => { phases.push(f.db.isTransaction); if (f.db.isTransaction) throw cause }
      const pending = operation === 'hide' ? f.navigation.hide(await f.hideRequest(f.book, target.id), guard)
        : f.navigation.restore(await f.restoreRequest(f.book, target.start.offset), guard)
      await expect(pending).rejects.toMatchObject({ code: cause instanceof AppError ? 'CANCELLED' : 'STORAGE_FAILED' })
      expect(phases).toContain(true); expect(f.data()).toEqual(before)
    }
    expect(f.committed).not.toHaveBeenCalled()
  })

  it('通知失败仍返回已提交成功；其他连接可读到hide和restore，不伪装回滚', async () => {
    const f = await setup(), target = (await f.visible(f.book.id)).items[1]
    f.committed.mockImplementation(() => { throw new Error('search notification unavailable') })
    await expect(f.hide(f.book, target.id)).resolves.toEqual({ ...request(f.book.id), accepted: true })
    const external = new DatabaseConnection(f.fixture.connection.filename).open()
    try {
      expect(external.database.prepare('SELECT hidden FROM chapters WHERE id = ?').get(target.id)?.hidden).toBe(1)
      await expect(f.restore(f.book, target.start.offset)).resolves.toEqual({ ...request(f.book.id), accepted: true })
      expect(external.database.prepare('SELECT hidden FROM chapters WHERE id = ?').get(target.id)?.hidden).toBe(0)
      expect(external.database.prepare('SELECT count(*) AS n FROM chapter_hidden_choices WHERE book_id = ?').get(f.book.id)?.n).toBe(0)
    } finally { external.close() }
    expect(f.committed).toHaveBeenCalledTimes(2)
  })

  it.each(['hide', 'restore'] as const)('%s 预读后其他连接改变选择，事务内拒绝旧修订且不覆盖对方提交', async (operation) => {
    const f = await setup(), items = (await f.visible(f.book.id)).items, target = items[1]
    if (operation === 'restore') await f.hide(f.book, target.id)
    f.committed.mockClear()
    const hide = await f.hideRequest(f.book, target.id), restore = await f.restoreRequest(f.book, target.start.offset)
    const external = new DatabaseConnection(f.fixture.connection.filename).open()
    let committed: ReturnType<typeof f.data> | undefined
    const change = () => {
      const repo = new SqliteChaptersRepository(external, () => now), snapshot = repo.getHiddenSnapshot(f.book.id)
      repo.hideChapter({ bookId: f.book.id, contentHash: f.book.contentHash, chapterId: items[2].id,
        expectedRevision: snapshot.revision, expectedGeneration: snapshot.book.analysis!.generation })
      committed = f.data()
    }
    try {
      if (operation === 'hide') {
        const read = f.context.chapters.getHiddenSnapshot.bind(f.context.chapters)
        vi.spyOn(f.context.chapters, 'getHiddenSnapshot').mockImplementationOnce((id) => { const result = read(id); change(); return result })
      } else {
        const read = f.context.chapters.getHiddenPage.bind(f.context.chapters)
        vi.spyOn(f.context.chapters, 'getHiddenPage').mockImplementationOnce((id, page) => { const result = read(id, page); change(); return result })
      }
      await expect(operation === 'hide' ? f.navigation.hide(hide) : f.navigation.restore(restore)).rejects.toMatchObject({ code: 'CONFLICT' })
      expect(committed).toBeDefined(); expect(f.data()).toEqual(committed); expect(f.committed).not.toHaveBeenCalled()
    } finally { external.close() }
  })

  it('真实搜索章节来源随hide/restore刷新，旧来源修订失效而正文与标题元数据保持', async () => {
    const f = await setup(), sources = createChapterSearchSourceReader(f.context.chapters)
    const original = sources(f.book.id), target = (await f.visible(f.book.id)).items[1], before = f.data()
    await f.hide(f.book, target.id)
    const hidden = sources(f.book.id)
    expect(hidden.revision).not.toBe(original.revision)
    expect(hidden.documents.map((item) => item.source.id)).toEqual(original.documents.filter((item) => item.source.id !== target.id).map((item) => item.source.id))
    await f.restore(f.book, target.start.offset)
    expect(sources(f.book.id)).toEqual(original)
    expect(f.data().books).toEqual(before.books); expect(f.data().reading_progress).toEqual(before.reading_progress)
    expect(f.library.getSearchSnapshot).not.toHaveBeenCalled()
  })
})
