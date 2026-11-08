// @vitest-environment node
import { createHash, randomUUID } from 'node:crypto'
import * as files from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { build } from 'vite'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { DatabaseConnection } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { BookImportService } from '../../src/main/services/book-import-service'
import { ChapterMaintenance } from '../../src/main/services/chapters/maintenance'
import { createChapterProcessor } from '../../src/main/services/chapters/processor'
import { analyzeTxtChapters } from '../../src/main/services/chapters/outline'
import { PostImportQueue } from '../../src/main/services/import/post-processing-queue'
import { TaskCoordinator } from '../../src/main/services/tasks/coordinator'

const workerFile = path.resolve('.vite/test-chapter-maintenance/worker.cjs')
beforeAll(async () => {
  await build({ configFile: false, logLevel: 'silent', build: { ssr: path.resolve('src/main/services/chapters/worker-entry.ts'),
    outDir: path.dirname(workerFile), emptyOutDir: true, rollupOptions: { output: { format: 'cjs', entryFileNames: 'worker.cjs' } } } })
}, 30_000)
let root: string, userData: string, connection: DatabaseConnection, tasks: TaskCoordinator
let maintenance: ChapterMaintenance | undefined, queue: PostImportQueue | undefined
beforeEach(async () => {
  root = await files.mkdtemp(path.join(tmpdir(), 'congread-chapter-maintenance-'))
  userData = path.join(root, 'data'); await files.mkdir(userData)
  connection = new DatabaseConnection(path.join(userData, 'congread.sqlite'), 1000, 'DELETE').open()
  tasks = new TaskCoordinator()
})
afterEach(async () => {
  maintenance?.dispose(); maintenance = undefined; queue?.dispose(); queue = undefined
  await tasks.beginShutdown(); connection.close(); await files.rm(root, { recursive: true, force: true })
})
async function fixture(contents: readonly string[]) {
  const context = createSqliteRepositoryContext(connection), books = []
  for (const [index, content] of contents.entries()) {
    const source = path.join(root, `source-${index}.txt`)
    await files.writeFile(source, content)
    const book = await new BookImportService(userData, context.library).import(source)
    books.push(book)
  }
  queue = new PostImportQueue(userData, context.library, tasks)
  maintenance = new ChapterMaintenance(userData, context.library, context.chapters,
    createChapterProcessor(userData, context.chapters, workerFile), tasks, queue)
  return { context, books }
}
async function withoutManifest(bookId: string) {
  await files.unlink(path.join(userData, 'books', bookId, 'processing.pending.json'))
}

it('旧书无待办时用真实 Worker 自动补齐目录，重启扫描不重复计算空目录或已完成目录', async () => {
  const { context, books } = await fixture(['第一章 开始\n\n正文\n\n第二章 继续\n结尾', '只是普通正文，没有标题。'])
  for (const book of books) await withoutManifest(book.id)
  const realPage = context.library.listIndexBookIds.bind(context.library)
  const pages = vi.spyOn(context.library, 'listIndexBookIds').mockImplementation(async (afterId, limit) => {
    expect(limit).toBe(128)
    return (await realPage(afterId, limit)).slice(0, 1)
  })
  expect(await maintenance!.startAll().done).toEqual({ state: 'completed', visited: 2, queued: 0, ready: 2, failed: 0, unsupported: 0 })
  expect(pages).toHaveBeenCalledTimes(3)
  const snapshots = books.map((book) => context.chapters.getSnapshot(book.id))
  expect(snapshots.map((book) => book.analysis?.chapterCount).sort()).toEqual([0, 2])
  expect(snapshots.every((book) => book.state === 'ready')).toBe(true)
  for (const book of books) {
    expect(tasks.getLatestAnalysisTask(book.id, book.contentHash)).toMatchObject({ type: 'analyze', state: 'succeeded' })
    expect(tasks.getLatestAnalysisTask(book.id, 'a'.repeat(64))).toBeNull()
  }
  expect(tasks.getLatestAnalysisTask('missing', books[0]!.contentHash)).toBeNull()
  expect(await maintenance!.startAll().done).toEqual({ state: 'completed', visited: 2, queued: 0, ready: 2, failed: 0, unsupported: 0 })
  expect(books.map((book) => context.chapters.getSnapshot(book.id).analysis?.generation)).toEqual(
    snapshots.map((book) => book.analysis?.generation))
  expect((await new BookImportService(userData, context.library).read(books[0]!.id)).text).toContain('第二章')
})

it('模拟规则升级会重算低版本代次，真实未来版本则拒绝降级', async () => {
  const text = '第一章 规则旧稿\n\n正文'
  const { context, books } = await fixture([text]), book = books[0]!
  await withoutManifest(book.id)
  const initial = context.chapters.replace({ bookId: book.id, contentHash: book.contentHash, expectedGeneration: null,
    generation: randomUUID(), outline: analyzeTxtChapters(text) })
  let simulatedOldRule = true
  const legacySnapshot = { getSnapshot: (id: string) => {
    const current = context.chapters.getSnapshot(id)
    if (!simulatedOldRule) return current
    simulatedOldRule = false
    return { ...current, state: 'stale' as const, analysis: { ...current.analysis!, ruleVersion: 0 } }
  } }
  const upgraded = new ChapterMaintenance(userData, context.library, legacySnapshot,
    createChapterProcessor(userData, context.chapters, workerFile), tasks, queue!)
  expect(await upgraded.startAll().done).toMatchObject({ state: 'completed', ready: 1, failed: 0 })
  upgraded.dispose()
  const next = context.chapters.getSnapshot(book.id)
  expect(next.analysis?.generation).not.toBe(initial.generation)
  connection.database.prepare('UPDATE chapter_analyses SET rule_version=2 WHERE book_id=?').run(book.id)
  const future = context.chapters.getSnapshot(book.id)
  expect(future.state).toBe('stale')
  expect(await maintenance!.startAll().done).toMatchObject({ state: 'completed', ready: 0, failed: 1 })
  expect(context.chapters.getSnapshot(book.id).analysis?.generation).toBe(next.analysis?.generation)
})

it('有持久 analyze 待办时由导入队列独占，维护扫描不重复创建相同章节任务', async () => {
  const { context, books } = await fixture(['第一章 开始\n\n正文'])
  const processor = createChapterProcessor(userData, context.chapters, workerFile)
  queue!.register('analyze', processor)
  await queue!.resume()
  const report = await maintenance!.startAll().done
  expect(report).toMatchObject({ state: 'completed', visited: 1, failed: 0 })
  await vi.waitFor(() => expect(tasks.list().filter((task) => task.type === 'analyze' && task.state === 'succeeded')).toHaveLength(1))
  expect(tasks.list().filter((task) => task.type === 'analyze')).toHaveLength(1)
  expect(context.chapters.getSnapshot(books[0]!.id).state).toBe('ready')
})

it('一个旧书规范正文损坏只使该书失败，其他旧书继续补建且不破坏阅读', async () => {
  const { context, books } = await fixture(['第一章 坏书\n正文', '第一章 好书\n\n正文'])
  for (const book of books) await withoutManifest(book.id)
  const bad = books[0]!
  await files.writeFile(path.join(userData, 'books', bad.id, 'content.txt'), '被外部改写')
  expect(await maintenance!.startAll().done).toEqual({ state: 'completed', visited: 2, queued: 0, ready: 1, failed: 1, unsupported: 0 })
  expect(context.chapters.getSnapshot(bad.id).analysis).toBeNull()
  expect(context.chapters.getSnapshot(books[1]!.id).state).toBe('ready')
  expect((await new BookImportService(userData, context.library).read(books[1]!.id)).text).toContain('好书')
})

it('正文事实变更后重建过期目录，不发布旧摘要或旧 Locator', async () => {
  const oldText = '第一章 旧稿\n\n正文', newText = '第一章 新稿\n\n正文\n\n第二章 后记\n结尾'
  const { context, books } = await fixture([oldText]), book = books[0]!
  await withoutManifest(book.id)
  const original = context.chapters.replace({ bookId: book.id, contentHash: book.contentHash, expectedGeneration: null,
    generation: randomUUID(), outline: analyzeTxtChapters(oldText) })
  const newHash = createHash('sha256').update(newText).digest('hex')
  connection.database.prepare('UPDATE books SET content_hash=?, content_length=? WHERE id=?').run(newHash, newText.length, book.id)
  await files.writeFile(path.join(userData, 'books', book.id, 'content.txt'), newText)
  expect(context.chapters.getSnapshot(book.id).state).toBe('stale')
  expect(await maintenance!.startAll().done).toEqual({ state: 'completed', visited: 1, queued: 0, ready: 1, failed: 0, unsupported: 0 })
  const updated = context.chapters.getSnapshot(book.id)
  expect(updated.analysis).toMatchObject({ contentHash: newHash, contentLength: newText.length, chapterCount: 2 })
  expect(updated.analysis?.generation).not.toBe(original.generation)
  const page = context.chapters.getPage(book.id, { afterOrder: null, limit: 128, includeHidden: true,
    expectedGeneration: updated.analysis!.generation })
  expect(page.items.map((entry) => entry.title)).toEqual(['第一章 新稿', '第二章 后记'])
})

it('退出时停止容量等待与全书扫描，不在关闭存储后留下后台枚举', async () => {
  const { context, books } = await fixture(['第一章 开始\n\n正文'])
  await withoutManifest(books[0]!.id)
  let release!: () => void
  const waiting = new Promise<void>((resolve) => { release = resolve })
  for (let index = 0; index < 63; index++) tasks.enqueue({ id: `occupy-${index}`, type: 'backup', execute: () => waiting })
  const batch = maintenance!.startAll()
  await vi.waitFor(() => expect(tasks.list()).toHaveLength(63))
  await new Promise((resolve) => setTimeout(resolve, 20))
  maintenance!.dispose(); queue!.dispose()
  for (let index = 0; index < 63; index++) tasks.cancel(`occupy-${index}`)
  release()
  expect((await batch.done).state).toBe('cancelled')
  expect(context.chapters.getSnapshot(books[0]!.id).analysis).toBeNull()
})

it('退出时计算可取消，但已经进入关键提交的章节任务必须等待收尾', async () => {
  const { context, books } = await fixture(['第一章 开始\n\n正文'])
  await withoutManifest(books[0]!.id)
  let entered!: () => void, release!: () => void
  const committing = new Promise<void>((resolve) => { entered = resolve })
  const held = new Promise<void>((resolve) => { release = resolve })
  const guarded = new ChapterMaintenance(userData, context.library, context.chapters,
    async (_job, task) => {
      expect(task.enterCommit()).toBe(true)
      entered(); await held
      expect(task.enterFinalize()).toBe(true)
    }, tasks, queue!)
  try {
    const batch = guarded.startAll()
    await committing
    guarded.dispose()
    let settled = false
    void batch.done.then(() => { settled = true })
    const shutdown = tasks.beginShutdown()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(settled).toBe(false)
    expect(tasks.list().find((task) => task.type === 'analyze')).toMatchObject({ state: 'running', phase: 'committing' })
    release()
    await shutdown
    expect((await batch.done).state).toBe('cancelled')
    expect(tasks.list().find((task) => task.type === 'analyze')?.state).toBe('succeeded')
  } finally { release(); guarded.dispose() }
})
