// @vitest-environment node
import { createHash, randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MAX_CHAPTER_PAGE_SIZE } from '../../src/shared/chapters/contracts'
import { createTxtLocator } from '../../src/shared/locator'
import type { Book } from '../../src/shared/models'
import { createTestDatabase, DatabaseConnection } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { ChapterNavigation } from '../../src/main/services/chapters/navigation'
import { analyzeTxtChapters, type TxtChapterOutline } from '../../src/main/services/chapters/outline'
import { TaskCoordinator } from '../../src/main/services/tasks/coordinator'
import { AppError } from '../../src/main/services/errors'

const now = '2026-10-12T00:00:00.000Z'
const text = '序言😀\n\n第一卷 起点\n\n第一章 初见\n正文😀\n\n第二章 后续\n尾声'
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const request = (bookId: string) => ({ schemaVersion: 1 as const, bookId })
const fixtures: ReturnType<typeof createTestDatabase>[] = []
afterEach(() => { for (const fixture of fixtures.splice(0)) fixture.dispose() })

function setup() {
  const fixture = createTestDatabase(); fixtures.push(fixture)
  const context = createSqliteRepositoryContext(fixture.connection, () => now)
  const tasks = new TaskCoordinator({ now: () => now })
  const library = { getSearchSnapshot: vi.fn(async () => { throw new Error('SQLite must not use the legacy path') }) }
  const navigation = new ChapterNavigation(library, tasks, context.chapters)
  const add = async (content = text, id = randomUUID()) => {
    const book: Book = { id, title: '目录样本', originalFileName: '样本.txt', originalPath: 'Z:\\fixture\\never-created.txt',
      sourceEncoding: 'utf-8', contentHash: hash(content), contentLength: content.length, importedAt: now, lastReadAt: null,
      progress: { anchorOffset: 0, percentage: 0, updatedAt: null } }
    await context.library.add(book)
    return book
  }
  const replace = (book: Book, outline = analyzeTxtChapters(text)) => context.chapters.replace({ bookId: book.id,
    contentHash: book.contentHash, generation: randomUUID(), expectedGeneration: context.chapters.getSnapshot(book.id).analysis?.generation ?? null, outline })
  const ready = async (bookId: string) => {
    const { facts } = await navigation.status(request(bookId))
    if (facts.state !== 'ready') throw new Error(`Expected ready, got ${facts.state}`)
    return facts
  }
  const page = (bookId: string, revision: string, cursor: string | null = null, pageSize = MAX_CHAPTER_PAGE_SIZE) =>
    navigation.page({ ...request(bookId), revision, cursor, pageSize })
  const locate = (book: Book, revision: string, offset: number, contentHash = book.contentHash) =>
    navigation.locate({ ...request(book.id), revision, contentHash, locator: createTxtLocator(offset, offset) })
  return { fixture, context, db: fixture.connection.database, tasks, library, navigation, add, replace, ready, page, locate }
}

describe('SQLite 只读章节目录', () => {
  it('Legacy 只读取元数据并明确不支持，缺失或软删除保持 NOT_FOUND', async () => {
    const f = setup(), book = await f.add()
    const snapshot = await f.context.library.getSearchSnapshot(book.id)
    const library = { getSearchSnapshot: vi.fn(async () => snapshot) }
    const navigation = new ChapterNavigation(library, f.tasks)
    await expect(navigation.status(request(book.id))).resolves.toEqual({ ...request(book.id),
      facts: { state: 'unsupported', reason: 'legacy' }, task: null })
    await expect(navigation.page({ ...request(book.id), revision: hash('legacy'), cursor: null, pageSize: 128 }))
      .rejects.toMatchObject({ code: 'UNSUPPORTED_FORMAT' })
    await expect(navigation.locate({ ...request(book.id), revision: hash('legacy'), contentHash: book.contentHash,
      locator: createTxtLocator(0, 0) })).rejects.toMatchObject({ code: 'UNSUPPORTED_FORMAT' })
    library.getSearchSnapshot.mockResolvedValueOnce({ ...snapshot, book: { ...snapshot.book, deletedAt: now } })
    await expect(navigation.status(request(book.id))).rejects.toMatchObject({ code: 'BOOK_NOT_FOUND' })
    library.getSearchSnapshot.mockRejectedValueOnce(new AppError('BOOK_NOT_FOUND', 'fixture missing'))
    await expect(navigation.status(request('missing'))).rejects.toMatchObject({ code: 'BOOK_NOT_FOUND' })
  })

  it.each(['status', 'page', 'locate'] as const)('捕获目录后外部连接提交时 %s 拒绝已知陈旧快照，随后可重新读取', async (operation) => {
    const f = setup(), book = await f.add()
    f.replace(book)
    const initial = f.context.chapters.getVisibleOutline(book.id)
    const { facts } = await new ChapterNavigation(f.library, f.tasks, f.context.chapters).status(request(book.id))
    if (facts.state !== 'ready') throw new Error('Expected ready')
    const external = new DatabaseConnection(f.fixture.connection.filename).open()
    try {
      const read = f.context.chapters.getVisibleOutline.bind(f.context.chapters)
      vi.spyOn(f.context.chapters, 'getVisibleOutline').mockImplementationOnce((id) => {
        const captured = read(id)
        external.database.prepare('UPDATE chapters SET hidden = 1 WHERE id = ?').run(initial.items[1].id)
        return captured
      })
      const pending = operation === 'status' ? f.navigation.status(request(book.id)) : operation === 'page'
        ? f.page(book.id, facts.revision) : f.locate(book, facts.revision, text.length)
      await expect(pending).rejects.toMatchObject({ code: 'CONFLICT' })
      expect((await f.ready(book.id)).visibleCount).toBe(2)
    } finally { external.close() }
  })

  it.each(['page', 'locate'] as const)('微任务中正文变更后 %s 使用最终事实校验，拒绝旧 token 和 Locator', async (operation) => {
    const f = setup(), book = await f.add()
    f.replace(book)
    const facts = await f.ready(book.id)
    const external = new DatabaseConnection(f.fixture.connection.filename).open()
    try {
      const changed = Promise.resolve().then(() => {
        external.database.prepare('UPDATE books SET content_hash = ? WHERE id = ?').run(hash('new body'), book.id)
      })
      const pending = operation === 'page' ? f.page(book.id, facts.revision) : f.locate(book, facts.revision, text.length)
      await changed
      await expect(pending).rejects.toMatchObject({ code: 'CONFLICT' })
      await expect(f.navigation.status(request(book.id))).resolves.toMatchObject({ facts: { state: 'stale' } })
    } finally { external.close() }
  })

  it('目录元数据与条目使用同一 SQLite 读快照，外部隐藏不会混入一半新事实', async () => {
    const f = setup(), book = await f.add()
    f.replace(book)
    const original = f.context.chapters.getVisibleOutline(book.id)
    const external = new DatabaseConnection(f.fixture.connection.filename).open()
    const prepare = f.db.prepare.bind(f.db)
    let changed = false
    try {
      vi.spyOn(f.db, 'prepare').mockImplementation((sql) => {
        if (!changed && sql.includes('SELECT c.id, c.parent_id')) {
          changed = true
          external.database.prepare('UPDATE chapters SET hidden = 1 WHERE id = ?').run(original.items[1].id)
        }
        return prepare(sql)
      })
      expect(f.context.chapters.getVisibleOutline(book.id)).toEqual(original)
      expect(changed).toBe(true)
      expect(f.context.chapters.getVisibleOutline(book.id).items).toHaveLength(2)
    } finally { external.close() }
  })

  it('命中缓存后也复核读取修订，检测到外部提交就拒绝缓存结果', async () => {
    const f = setup(), book = await f.add()
    f.replace(book)
    const facts = await f.ready(book.id)
    const external = new DatabaseConnection(f.fixture.connection.filename).open()
    try {
      const getRevision = f.context.chapters.getReadRevision.bind(f.context.chapters)
      vi.spyOn(f.context.chapters, 'getReadRevision').mockImplementationOnce(() => {
        const before = getRevision()
        external.database.prepare('UPDATE chapters SET hidden = 1 WHERE book_id = ?').run(book.id)
        return before
      })
      await expect(f.navigation.status(request(book.id))).rejects.toMatchObject({ code: 'CONFLICT' })
      const current = await f.ready(book.id)
      expect(current.visibleCount).toBe(0)
      expect(current.revision).not.toBe(facts.revision)
    } finally { external.close() }
  })

  it('两万项目录仍仅返回128项，末页不截断，损坏事实不得伪装为空目录', async () => {
    const f = setup(), content = '文'.repeat(20_000), book = await f.add(content)
    const outline: TxtChapterOutline = { ruleVersion: 1, contentLength: content.length,
      chapters: Array.from({ length: 20_000 }, (_, order) => ({ title: `第${order + 1}章`, kind: 'chapter',
        number: order + 1, level: 0, order, parentOrder: null,
        start: createTxtLocator(order, content.length), end: createTxtLocator(order + 1, content.length) })) }
    f.replace(book, outline)
    const facts = await f.ready(book.id)
    expect(facts.visibleCount).toBe(20_000)
    const first = await f.page(book.id, facts.revision)
    expect(first.items).toHaveLength(128)
    expect(first.nextCursor).toBe(`${facts.revision}:127`)
    const last = await f.page(book.id, facts.revision, `${facts.revision}:19871`)
    expect(last.items).toHaveLength(128)
    expect(last.items.at(-1)).toMatchObject({ order: 19_999, title: '第20000章' })
    expect(last.nextCursor).toBeNull()
    f.db.prepare('UPDATE chapters SET start_locator_json = ? WHERE id = ?')
      .run(JSON.stringify(createTxtLocator(content.length + 1, content.length + 1)), first.items[0].id)
    await expect(f.navigation.status(request(book.id))).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
  })

  it('区分未分析、空目录、格式不支持及缺失/软删除，且不读取正文', async () => {
    const f = setup(), content = '没有标题的正文。', book = await f.add(content)
    await expect(f.navigation.status(request(book.id))).resolves.toMatchObject({ facts: { state: 'unanalysed' }, task: null })
    f.replace(book, analyzeTxtChapters(content))
    const facts = await f.ready(book.id)
    expect(facts.visibleCount).toBe(0)
    await expect(f.page(book.id, facts.revision)).resolves.toMatchObject({ items: [], nextCursor: null })
    await expect(f.locate(book, facts.revision, content.length)).resolves.toMatchObject({ chapter: null })
    expect(f.library.getSearchSnapshot).not.toHaveBeenCalled()

    const epub = await f.add('epub')
    f.db.prepare('DELETE FROM reading_progress WHERE book_id = ?').run(epub.id)
    f.db.prepare("UPDATE books SET format = 'epub' WHERE id = ?").run(epub.id)
    await expect(f.navigation.status(request(epub.id))).resolves.toMatchObject({ facts: { state: 'unsupported', reason: 'format' }, task: null })
    await expect(f.page(epub.id, facts.revision)).rejects.toMatchObject({ code: 'UNSUPPORTED_FORMAT' })
    await expect(f.navigation.status(request('missing'))).rejects.toMatchObject({ code: 'BOOK_NOT_FOUND' })
    await f.context.library.remove(book.id)
    await expect(f.navigation.status(request(book.id))).rejects.toMatchObject({ code: 'BOOK_NOT_FOUND' })
    await expect(f.page(book.id, facts.revision)).rejects.toMatchObject({ code: 'BOOK_NOT_FOUND' })
  })

  it('按半开范围匹配最深可见章节，隐藏子章后回退父卷，EOF 使用最后字符', async () => {
    const f = setup(), book = await f.add()
    f.replace(book)
    const facts = await f.ready(book.id), { items } = await f.page(book.id, facts.revision)
    const [volume, first, second] = items
    expect(items).toHaveLength(3)
    expect(first).toMatchObject({ parentId: volume.id, level: 1 })
    await expect(f.locate(book, facts.revision, 0)).resolves.toMatchObject({ chapter: null })
    await expect(f.locate(book, facts.revision, volume.start.offset)).resolves.toMatchObject({ chapter: volume })
    await expect(f.locate(book, facts.revision, first.start.offset)).resolves.toMatchObject({ chapter: first })
    await expect(f.locate(book, facts.revision, first.end.offset)).resolves.toMatchObject({ chapter: second })
    await expect(f.locate(book, facts.revision, text.length)).resolves.toMatchObject({ chapter: second })
    await expect(f.locate(book, facts.revision, text.length + 1)).rejects.toMatchObject({ code: 'INVALID_REQUEST' })

    const otherConnection = new DatabaseConnection(f.fixture.connection.filename).open()
    try { otherConnection.database.prepare('UPDATE chapters SET hidden = 1 WHERE id = ?').run(second.id) }
    finally { otherConnection.close() }
    await expect(f.locate(book, facts.revision, text.length)).rejects.toMatchObject({ code: 'CONFLICT' })
    const current = await f.ready(book.id)
    expect(current.visibleCount).toBe(2)
    await expect(f.locate(book, current.revision, text.length)).resolves.toMatchObject({ chapter: volume })
    f.db.prepare('UPDATE chapters SET hidden = 1 WHERE book_id = ?').run(book.id)
    const hidden = await f.ready(book.id)
    expect(hidden.visibleCount).toBe(0)
    await expect(f.locate(book, hidden.revision, text.length)).resolves.toMatchObject({ chapter: null })
  })

  it('目录跨 128 项边界，游标绑定原书和可见完整目录，阅读进度写入后仍可继续', async () => {
    const content = Array.from({ length: 300 }, (_, i) => `第${i + 1}章 分页\n\n正文\n\n`).join('')
    const f = setup(), book = await f.add(content), outline = analyzeTxtChapters(content)
    f.replace(book, outline)
    f.db.prepare('UPDATE chapters SET hidden = 1 WHERE book_id = ? AND sort_order % 13 = 0').run(book.id)
    const other = await f.add(content + '尾声'); f.replace(other, analyzeTxtChapters(content + '尾声'))
    const facts = await f.ready(book.id), otherFacts = await f.ready(other.id)
    const first = await f.page(book.id, facts.revision)
    expect(first.items).toHaveLength(128)
    expect(first.nextCursor).not.toBeNull()
    await expect(f.page(other.id, otherFacts.revision, first.nextCursor)).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(f.page(other.id, facts.revision, first.nextCursor)).rejects.toMatchObject({ code: 'CONFLICT' })
    await f.context.library.updateProgress(book.id, 7)
    expect((await f.ready(book.id)).revision).toBe(facts.revision)
    const second = await f.page(book.id, facts.revision, first.nextCursor)
    const last = await f.page(book.id, facts.revision, second.nextCursor)
    expect(last.nextCursor).toBeNull()
    expect([...first.items, ...second.items, ...last.items].map((chapter) => chapter.order))
      .toEqual(outline.chapters.filter((entry) => entry.order % 13 !== 0).map((entry) => entry.order))

    f.db.prepare('UPDATE chapters SET hidden = 1 WHERE id = ?').run(first.items[0].id)
    const changed = await f.ready(book.id)
    await expect(f.page(book.id, facts.revision, first.nextCursor)).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(f.page(book.id, changed.revision, first.nextCursor)).rejects.toMatchObject({ code: 'CONFLICT' })
  })

  it('范围、父级、规则/分析代次和内容摘要分别参与修订，当前 token 也拒绝旧正文定位', async () => {
    const f = setup(), book = await f.add()
    const outline = analyzeTxtChapters(text)
    f.replace(book, outline)
    const old = await f.ready(book.id), { items } = await f.page(book.id, old.revision)
    f.db.prepare('UPDATE chapters SET end_locator_json = ? WHERE id = ?')
      .run(JSON.stringify(createTxtLocator(items[1].end.offset - 1, text.length)), items[1].id)
    const rangeChanged = await f.ready(book.id)
    expect(rangeChanged.revision).not.toBe(old.revision)
    await expect(f.page(book.id, old.revision)).rejects.toMatchObject({ code: 'CONFLICT' })
    f.db.prepare('UPDATE chapters SET parent_id = NULL, level = 0 WHERE id = ?').run(items[1].id)
    const hierarchyChanged = await f.ready(book.id)
    expect(hierarchyChanged.revision).not.toBe(rangeChanged.revision)
    f.replace(book, outline)
    const rebuilt = await f.ready(book.id)
    expect(rebuilt.revision).not.toBe(old.revision)
    f.db.prepare('UPDATE chapter_analyses SET rule_version = rule_version + 1 WHERE book_id = ?').run(book.id)
    await expect(f.navigation.status(request(book.id))).resolves.toMatchObject({ facts: { state: 'stale' } })
    await expect(f.page(book.id, rebuilt.revision)).rejects.toMatchObject({ code: 'CONFLICT' })
    f.db.prepare('UPDATE chapter_analyses SET rule_version = ? WHERE book_id = ?').run(outline.ruleVersion, book.id)
    const newBook = { ...book, contentHash: hash('new') }
    f.db.prepare('UPDATE books SET content_hash = ? WHERE id = ?').run(newBook.contentHash, book.id)
    await expect(f.navigation.status(request(book.id))).resolves.toMatchObject({ facts: { state: 'stale', contentHash: newBook.contentHash } })
    f.replace(newBook, outline)
    const current = await f.ready(book.id)
    await expect(f.locate(book, current.revision, items[1].start.offset)).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(f.locate(newBook, current.revision, items[1].start.offset)).resolves.toMatchObject({ chapter: { title: items[1].title } })
  })

  it('事实快照与同书同摘要最新任务独立，分析失败不会抹掉已提交目录', async () => {
    const f = setup(), book = await f.add()
    f.replace(book)
    const analysisBook = { bookId: book.id, contentHash: book.contentHash }
    f.tasks.enqueue({ id: 'matching', type: 'analyze', analysisBook, execute: () => { throw new Error('fixture') } })
    f.tasks.enqueue({ id: 'old-content', type: 'analyze', analysisBook: { ...analysisBook, contentHash: hash('old') }, execute: () => undefined })
    f.tasks.enqueue({ id: 'other-book', type: 'analyze', analysisBook: { ...analysisBook, bookId: 'other' }, execute: () => undefined })
    await vi.waitFor(() => expect(f.tasks.get('matching')?.state).toBe('failed'))
    await expect(f.navigation.status(request(book.id))).resolves.toMatchObject({ facts: { state: 'ready', visibleCount: 3 },
      task: { id: 'matching', type: 'analyze', state: 'failed' } })
  })

  it('缓存超过四本时淘汰最久未使用的目录且重读修订稳定', async () => {
    const f = setup()
    const capture = vi.spyOn(f.context.chapters, 'getVisibleOutline')
    const books = await Promise.all(Array.from({ length: 5 }, (_, index) => f.add(`正文 ${index}`)))
    for (const book of books) f.replace(book, { ...analyzeTxtChapters(''), contentLength: book.contentLength } satisfies TxtChapterOutline)
    const original = await f.ready(books[0].id)
    for (const book of books.slice(1)) await f.ready(book.id)
    await f.ready(books[4].id)
    expect(capture).toHaveBeenCalledTimes(5)
    expect(await f.ready(books[0].id)).toEqual(original)
    expect(capture).toHaveBeenCalledTimes(6)
  })
})
