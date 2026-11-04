// @vitest-environment node
import { createHash } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { createTestDatabase } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { createTxtChapterId } from '../../src/main/db/chapters-repository'
import { analyzeTxtChapters } from '../../src/main/services/chapters/outline'
import { captureChapterSearchSources } from '../../src/main/services/search/chapter-sources'
import type { Book } from '../../src/shared/models'

const generation = '11111111-1111-4111-8111-111111111111'
const fixtures: ReturnType<typeof createTestDatabase>[] = []
afterEach(() => { for (const fixture of fixtures.splice(0)) fixture.dispose() })
async function setup(text: string) {
  const fixture = createTestDatabase(); fixtures.push(fixture)
  const context = createSqliteRepositoryContext(fixture.connection)
  const book: Book = { id: 'book-1', title: '自建章节搜索样本', originalFileName: '样本.txt', originalPath: 'Z:\synthetic\样本.txt',
    sourceEncoding: 'utf-8', contentHash: createHash('sha256').update(text).digest('hex'), contentLength: text.length,
    importedAt: '2026-10-13T00:00:00.000Z', lastReadAt: null,
    progress: { anchorOffset: 0, percentage: 0, updatedAt: null } }
  await context.library.add(book)
  const replace = () => context.chapters.replace({ bookId: book.id, contentHash: book.contentHash,
    expectedGeneration: null, generation, outline: analyzeTxtChapters(text) })
  return { fixture, context, book, replace }
}

it('未分析与已分析零章节的代次不同，不伪造章节搜索来源', async () => {
  const { context, book, replace } = await setup('普通正文，没有章节。')
  const pending = captureChapterSearchSources(context.chapters, book.id)
  expect(pending).toMatchObject({ state: 'pending', generation: null, documents: [] })
  replace()
  const empty = captureChapterSearchSources(context.chapters, book.id)
  expect(empty).toMatchObject({ state: 'ready', generation, documents: [] })
  expect(empty.revision).not.toBe(pending.revision)
  expect(Object.isFrozen(empty)).toBe(true)
  expect(Object.isFrozen(empty.documents)).toBe(true)
})

it('分页捕获处于同一 SQLite 只读快照，异常回滚且拒绝异步回调', async () => {
  const { context, fixture, book } = await setup('第一章 开始\n\n正文')
  expect(context.chapters.withReadSnapshot(() => fixture.connection.database.isTransaction)).toBe(true)
  expect(fixture.connection.database.isTransaction).toBe(false)
  expect(() => context.chapters.withReadSnapshot(() => {
    fixture.connection.database.prepare('UPDATE books SET title=? WHERE id=?').run('不应留下的标题', book.id)
    throw new Error('rollback')
  })).toThrowError(expect.objectContaining({ code: 'STORAGE_FAILED' }))
  expect((await context.library.get(book.id)).title).toBe(book.title)
  expect(() => context.chapters.withReadSnapshot(async () => undefined)).toThrow()
  expect(fixture.connection.database.isTransaction).toBe(false)
})

it('300 项跨页只取未隐藏的已提交标题、稳定 ID 与起点 Locator', async () => {
  const text = Array.from({ length: 300 }, (_, index) => `第${index + 1}章 分页\n\n正文\n\n`).join('')
  const { context, fixture, book, replace } = await setup(text)
  replace()
  const visible = captureChapterSearchSources(context.chapters, book.id)
  fixture.connection.database.prepare('UPDATE chapters SET hidden=1 WHERE sort_order % 7 = 0').run()
  const page = vi.spyOn(context.chapters, 'getPage')
  const result = captureChapterSearchSources(context.chapters, book.id)
  const expected = context.chapters.getPage(book.id, { afterOrder: null, limit: 128, includeHidden: true,
    expectedGeneration: generation }).items
  expect(result.state).toBe('ready')
  expect(result.generation).toBe(generation)
  expect(result.revision).not.toBe(visible.revision)
  expect(result.documents).toHaveLength(300 - Math.ceil(300 / 7))
  expect(page.mock.calls.slice(0, 3).map(([, request]) => request.limit)).toEqual([128, 128, 128])
  expect(page.mock.calls.slice(0, 3).every(([, request]) => request.includeHidden === false)).toBe(true)
  expect(result.documents[0]).toEqual({ field: 'chapter', source: { id: createTxtChapterId(book.id, book.contentHash,
    expected[1]!.start.offset), bookId: book.id, text: '第2章 分页', locator: expected[1]!.start } })
  expect(result.documents.at(-1)?.source.text).toBe('第300章 分页')
  expect(Object.isFrozen(result.documents[0])).toBe(true)
  expect(Object.isFrozen(result.documents[0]!.source)).toBe(true)
})

it('20,000 项真实 SQLite 章节捕获完整来源并记录耗时', async () => {
  const text = Array.from({ length: 20_000 }, (_, index) => `第${index + 1}章 分页\n\n正文\n\n`).join('')
  const { context, book, replace } = await setup(text)
  replace()
  const started = performance.now()
  const result = captureChapterSearchSources(context.chapters, book.id)
  const elapsed = performance.now() - started
  console.info(`20,000 chapter capture: ${elapsed.toFixed(1)} ms`)
  expect(result.documents).toHaveLength(20_000)
  expect(result.documents.at(-1)?.source.text).toBe('第20000章 分页')
})

it('正文或规则过期时不泄露旧目录，标题变化也改变来源修订', async () => {
  const { context, fixture, book, replace } = await setup('第一章 初见\n\n正文')
  replace()
  const before = captureChapterSearchSources(context.chapters, book.id)
  fixture.connection.database.prepare('UPDATE chapters SET title=? WHERE book_id=?').run('第一章 改名', book.id)
  const changed = captureChapterSearchSources(context.chapters, book.id)
  expect(changed.documents[0]!.source.text).toBe('第一章 改名')
  expect(changed.revision).not.toBe(before.revision)
  fixture.connection.database.prepare('UPDATE books SET content_hash=? WHERE id=?').run('a'.repeat(64), book.id)
  const stale = captureChapterSearchSources(context.chapters, book.id)
  expect(stale).toMatchObject({ state: 'pending', generation: null, documents: [] })
  expect(stale.revision).not.toBe(changed.revision)
})

it('分页期间代次变化或隐藏行混入时拒绝半份搜索目录', async () => {
  const text = Array.from({ length: 140 }, (_, index) => `第${index + 1}章 分页\n\n正文\n\n`).join('')
  const { context, book, replace } = await setup(text)
  replace()
  const realPage = context.chapters.getPage.bind(context.chapters)
  let calls = 0
  const changed = { getSnapshot: context.chapters.getSnapshot.bind(context.chapters), getPage: (...args: Parameters<typeof realPage>) => {
    const page = realPage(...args)
    if (++calls === 1) context.chapters.replace({ bookId: book.id, contentHash: book.contentHash,
      expectedGeneration: generation, generation: '22222222-2222-4222-8222-222222222222', outline: analyzeTxtChapters(text) })
    return page
  } }
  expect(() => captureChapterSearchSources(changed, book.id)).toThrow()
  const malformed = { getSnapshot: context.chapters.getSnapshot.bind(context.chapters), getPage: (...args: Parameters<typeof realPage>) => {
    const page = realPage(...args)
    return { ...page, items: page.items.map((item, index) => index === 0 ? { ...item, hidden: true } : item) }
  } }
  expect(() => captureChapterSearchSources(malformed, book.id)).toThrowError(expect.objectContaining({ code: 'STORAGE_FAILED' }))
})
