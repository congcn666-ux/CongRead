// @vitest-environment node
import { createHash, randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as files from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import { build } from 'vite'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseConnection } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { createTxtChapterId } from '../../src/main/db/chapters-repository'
import { analyzeTxtChapters } from '../../src/main/services/chapters/outline'
import { createChapterProcessor } from '../../src/main/services/chapters/processor'
import { runChapterWorker } from '../../src/main/services/chapters/worker-client'
import type { ChapterWorkerResult } from '../../src/main/services/chapters/worker-protocol'
import { BookImportService } from '../../src/main/services/book-import-service'
import { PostImportQueue, type PostImportJob } from '../../src/main/services/import/post-processing-queue'
import { readPostImportWork } from '../../src/main/services/import/post-processing'
import { TaskCoordinator, type TaskExecutionContext } from '../../src/main/services/tasks/coordinator'
import type { Book } from '../../src/shared/models'
import { CHAPTER_CORPUS } from '../fixtures/chapters/corpus'

// These wrappers observe real OS threads and filesystem calls. Worker code runs
// in its own runtime and uses the actual filesystem, without Vitest mocks.
const threads = vi.hoisted(() => ({ started: 0, active: 0, exited: 0 }))
vi.mock('node:worker_threads', async () => {
  const actual = await vi.importActual<typeof import('node:worker_threads')>('node:worker_threads')
  class ObservedWorker extends actual.Worker {
    constructor(...args: ConstructorParameters<typeof actual.Worker>) {
      super(...args); threads.started++; threads.active++
      this.once('exit', () => { threads.active--; threads.exited++ })
    }
  }
  return { ...actual, Worker: ObservedWorker }
})
vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs')
  return { ...actual, readSync: vi.fn(actual.readSync), readFileSync: vi.fn(actual.readFileSync),
    createReadStream: vi.fn(actual.createReadStream), openSync: vi.fn(actual.openSync) }
})
vi.mock('node:fs/promises', async () => {
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  return { ...actual, readFile: vi.fn(actual.readFile), open: vi.fn(actual.open) }
})

const workerFile = path.resolve('.vite/test-chapter-processor/worker.cjs')
const now = '2026-10-13T00:00:00.000Z'
const text = '第一卷 起点\n\n第一章 初见\n正文😀\n\n第二章 后续\n尾声'
let root: string, userData: string
const connections: DatabaseConnection[] = [], coordinators: TaskCoordinator[] = []
beforeAll(async () => {
  await build({ configFile: false, logLevel: 'silent', build: { ssr: path.resolve('src/main/services/chapters/worker-entry.ts'),
    outDir: path.dirname(workerFile), emptyOutDir: true, rollupOptions: { output: { format: 'cjs', entryFileNames: 'worker.cjs' } } } })
}, 30_000)
beforeEach(async () => {
  root = await files.mkdtemp(path.join(tmpdir(), 'congread-chapter-processor-')); userData = path.join(root, 'data')
  expect(threads.active).toBe(0); threads.started = 0; threads.exited = 0; vi.clearAllMocks()
})
afterEach(async () => {
  for (const tasks of coordinators.splice(0)) await tasks.beginShutdown()
  for (const connection of connections.splice(0)) connection.close()
  vi.restoreAllMocks()
  await files.rm(root, { recursive: true, force: true })
  expect(threads.active).toBe(0)
})
function database() {
  const connection = new DatabaseConnection(path.join(root, `${randomUUID()}.sqlite`)).open()
  connections.push(connection)
  return { connection, repository: createSqliteRepositoryContext(connection, () => now) }
}
function tasks() { const value = new TaskCoordinator(); coordinators.push(value); return value }
function execution(overrides: Partial<TaskExecutionContext> = {}) {
  return { signal: new AbortController().signal, reportProgress: vi.fn(() => true),
    enterCommit: vi.fn(() => true), enterFinalize: vi.fn(() => true), ...overrides }
}
async function fixture(content = text) {
  const { connection, repository } = database(), id = randomUUID()
  const book: Book = { id, title: '自建章节提交样本', originalFileName: 'sample.txt', originalPath: path.join(root, 'source.txt'),
    sourceEncoding: 'utf-8', contentHash: createHash('sha256').update(content).digest('hex'), contentLength: content.length,
    importedAt: now, lastReadAt: null, progress: { anchorOffset: 0, percentage: 0, updatedAt: null } }
  await repository.library.add(book)
  const directory = path.join(userData, 'books', id), filename = path.join(directory, 'content.txt')
  await files.mkdir(directory, { recursive: true }); await files.writeFile(filename, content)
  const job = { bookId: id, contentHash: book.contentHash }, db = connection.database
  const data = () => Object.fromEntries(['books', 'reading_progress', 'reader_settings', 'chapters', 'annotations', 'chapter_analyses', 'chapter_hidden_choices', 'chapter_hidden_state']
    .map((table) => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]))
  const page = () => repository.chapters.getPage(id, { afterOrder: null, limit: 128, includeHidden: true,
    expectedGeneration: repository.chapters.getSnapshot(id).analysis?.generation ?? null })
  const seed = (outline = analyzeTxtChapters(content)) => repository.chapters.replace({ ...job, outline,
    expectedGeneration: repository.chapters.getSnapshot(id).analysis?.generation ?? null, generation: randomUUID() })
  return { connection, repository, book, directory, filename, job, db, data, page, seed }
}
function afterWorker(action: (result: ChapterWorkerResult) => void | Promise<void>): typeof runChapterWorker {
  return async (...args) => { const result = await runChapterWorker(...args); await action(result); return result }
}
async function terminal(coordinator: TaskCoordinator, id: string, state: 'succeeded' | 'failed' | 'cancelled') {
  await vi.waitFor(() => expect(coordinator.get(id)?.state).toBe(state), { timeout: 30_000 })
}

describe('F01-05C3 真线程到 Main 章节事务', () => {
  it('提交通知在真实事务可见之后、finalize之前触发，finalize失败仍保留通知', async () => {
    const f = await fixture(), order: string[] = []
    const committed = vi.fn((bookId: string) => {
      expect(bookId).toBe(f.book.id)
      expect(f.repository.chapters.getSnapshot(bookId).state).toBe('ready')
      expect(f.page().items.length).toBeGreaterThan(0)
      order.push('committed')
    })
    const context = execution({ enterFinalize: () => { order.push('finalize'); return false } })
    await expect(createChapterProcessor(userData, f.repository.chapters, workerFile, { onCommitted: committed })(f.job, context))
      .rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    expect(committed).toHaveBeenCalledOnce(); expect(order).toEqual(['committed', 'finalize'])
    expect(f.repository.chapters.getSnapshot(f.book.id).state).toBe('ready')
  })

  it('通知抛出不能把已提交目录伪装成失败或回滚', async () => {
    const f = await fixture(), committed = vi.fn(() => { throw new Error('notification unavailable') })
    await createChapterProcessor(userData, f.repository.chapters, workerFile, { onCommitted: committed })(f.job, execution())
    expect(committed).toHaveBeenCalledOnce(); expect(f.repository.chapters.getSnapshot(f.book.id).state).toBe('ready')
  })

  it('真实事务回滚不发送章节已提交通知', async () => {
    const f = await fixture(), before = f.data(), committed = vi.fn()
    f.db.exec("CREATE TRIGGER notify_fault BEFORE INSERT ON chapter_analyses BEGIN SELECT RAISE(ABORT, 'fault'); END")
    await expect(createChapterProcessor(userData, f.repository.chapters, workerFile, { onCommitted: committed })(f.job, execution()))
      .rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    expect(f.data()).toEqual(before); expect(committed).not.toHaveBeenCalled()
  })

  it.each(CHAPTER_CORPUS.filter((sample) => ['volumes', 'english-roman', 'unicode-indentation'].includes(sample.id)))
    ('$id 在实际线程退出后提交正确层级、稳定 ID 和 Locator，Main 不读取全文', async (sample) => {
      const content = sample.lines.join('\n'), f = await fixture(content), context = execution(), before = f.data()
      const original = await files.readFile(f.filename), expected = analyzeTxtChapters(content)
      const replace = f.repository.chapters.replace.bind(f.repository.chapters)
      const replacement = vi.spyOn(f.repository.chapters, 'replace').mockImplementation((...args) => {
        expect(threads.active).toBe(0); expect(threads.exited).toBe(1)
        expect(context.enterCommit).toHaveBeenCalledOnce(); return replace(...args)
      })
      vi.clearAllMocks()
      await createChapterProcessor(userData, f.repository.chapters, workerFile)(f.job, context)
      expect(fs.readSync).not.toHaveBeenCalled(); expect(fs.readFileSync).not.toHaveBeenCalled()
      expect(fs.createReadStream).not.toHaveBeenCalled(); expect(files.readFile).not.toHaveBeenCalled(); expect(files.open).not.toHaveBeenCalled()
      expect(fs.openSync).toHaveBeenCalledWith(f.filename,
        fs.constants.O_RDONLY | (process.platform === 'win32' ? 0 : fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK))
      expect(replacement).toHaveBeenCalledOnce(); expect(context.enterFinalize).toHaveBeenCalledOnce()
      const page = f.page(), state = f.repository.chapters.getSnapshot(f.book.id)
      expect(state).toMatchObject({ state: 'ready', analysis: { chapterCount: sample.expected.length, ruleVersion: 1,
        contentHash: f.book.contentHash, contentLength: content.length } })
      expect(page.items.map(({ title, order, level, start, end, parentId }) => ({ title, order, level, start, end, parentId })))
        .toEqual(expected.chapters.map((entry) => ({ title: entry.title, order: entry.order, level: entry.level, start: entry.start,
          end: entry.end, parentId: entry.parentOrder === null ? null : page.items[entry.parentOrder].id })))
      expect(page.items.map((entry) => entry.title)).toEqual(sample.expected.map((entry) => entry.title))
      for (const chapter of page.items) expect(chapter.id).toBe(createTxtChapterId(f.book.id, f.book.contentHash, chapter.start.offset))
      expect(f.data().books).toEqual(before.books); expect(f.data().reading_progress).toEqual(before.reading_progress)
      expect((await files.readFile(f.filename)).equals(original)).toBe(true); expect(await files.readdir(f.directory)).toEqual(['content.txt'])
    })

  it.each(['', '正文没有标题😀。'])('空目录内容 %j 完成后真实重开仍记录规则和代次', async (content) => {
    const f = await fixture(content)
    await createChapterProcessor(userData, f.repository.chapters, workerFile)(f.job, execution())
    const snapshot = f.repository.chapters.getSnapshot(f.book.id)
    expect(snapshot).toMatchObject({ state: 'ready', analysis: { chapterCount: 0, ruleVersion: 1 } }); expect(f.page().items).toEqual([])
    f.connection.close()
    const reopened = new DatabaseConnection(f.connection.filename).open(); connections.push(reopened)
    expect(createSqliteRepositoryContext(reopened).chapters.getSnapshot(f.book.id)).toEqual(snapshot)
  })

  it.each(['null', 'extra', 'id', 'hash', 'cancelled', 'deleted', 'format', 'future-rule', 'missing', 'stale-hash'])
    ('先验 %s 拒绝且不启动线程、不变更目录', async (kind) => {
      const f = await fixture(), controller = new AbortController()
      let job: unknown = f.job, code = 'CANCELLED'
      if (kind === 'null') { job = null; code = 'INVALID_REQUEST' }
      if (kind === 'extra') { job = { ...f.job, path: f.filename }; code = 'INVALID_REQUEST' }
      if (kind === 'id') { job = { ...f.job, bookId: f.book.id + '\n' }; code = 'INVALID_REQUEST' }
      if (kind === 'hash') { job = { ...f.job, contentHash: f.book.contentHash + '\n' }; code = 'INVALID_REQUEST' }
      if (kind === 'cancelled') controller.abort()
      if (kind === 'deleted') await f.repository.books.softDelete(f.book.id)
      if (kind === 'format') { f.db.exec('DELETE FROM reading_progress'); f.db.exec("UPDATE books SET format = 'pdf'") }
      if (kind === 'future-rule') { f.seed({ ...analyzeTxtChapters(text), ruleVersion: 2 }); code = 'STORAGE_FAILED' }
      if (kind === 'missing') { f.db.exec('DELETE FROM books'); code = 'BOOK_NOT_FOUND' }
      if (kind === 'stale-hash') job = { ...f.job, contentHash: 'f'.repeat(64) }
      const before = f.data(), context = execution({ signal: controller.signal }), runner = vi.fn(runChapterWorker)
      await expect(createChapterProcessor(userData, f.repository.chapters, workerFile, { runWorker: runner })(job as PostImportJob, context))
        .rejects.toMatchObject({ code })
      expect(runner).not.toHaveBeenCalled(); expect(threads.started).toBe(0); expect(context.enterCommit).not.toHaveBeenCalled()
      expect(f.data()).toEqual(before)
    })

  it.each(['hash', 'length', 'format', 'deleted', 'hard-delete', 'generation', 'future-rule'])
    ('真线程完成后 %s 事实变化拒绝迟到结果，保留新的数据库事实', async (kind) => {
      const f = await fixture(), context = execution(); let changed: ReturnType<typeof f.data> | undefined
      const runner = afterWorker(() => {
        if (kind === 'hash') f.db.prepare('UPDATE books SET content_hash = ?').run('f'.repeat(64))
        if (kind === 'length') f.db.exec('UPDATE books SET content_length = content_length + 1')
        if (kind === 'format') { f.db.exec('DELETE FROM reading_progress'); f.db.exec("UPDATE books SET format = 'pdf'") }
        if (kind === 'deleted') f.db.prepare('UPDATE books SET deleted_at = ?').run(now)
        if (kind === 'hard-delete') f.db.exec('DELETE FROM books')
        if (kind === 'generation') f.seed()
        if (kind === 'future-rule') f.seed({ ...analyzeTxtChapters(text), ruleVersion: 2 })
        changed = f.data()
      })
      await expect(createChapterProcessor(userData, f.repository.chapters, workerFile, { runWorker: runner })(f.job, context)).rejects.toBeDefined()
      expect(changed).toBeDefined(); expect(f.data()).toEqual(changed); expect(context.enterCommit).not.toHaveBeenCalled()
      expect(threads.started).toBe(1); expect(threads.exited).toBe(1)
    })

  it.each(['modify', 'file-replace', 'folder-replace', 'owner', 'intent', 'hardlink', 'junction'])
    ('真线程完成后正文能力 %s 变化拒绝提交，保留外部变更', async (kind) => {
      const f = await fixture(), before = f.data(), context = execution(); let bytes: Buffer | undefined, names: string[] | undefined
      const runner = afterWorker(async () => {
        if (kind === 'modify') await files.writeFile(f.filename, '外部修改')
        if (kind === 'file-replace') { await files.rename(f.filename, f.filename + '.saved'); await files.writeFile(f.filename, text) }
        if (kind === 'folder-replace') {
          await files.rename(f.directory, f.directory + '-saved'); await files.mkdir(f.directory); await files.writeFile(f.filename, text)
        }
        if (kind === 'owner' || kind === 'intent') await files.writeFile(path.join(f.directory,
          kind === 'owner' ? 'import.owner.json' : 'import.pending.json'), 'unknown control bytes')
        if (kind === 'hardlink') await files.link(f.filename, f.filename + '.link')
        if (kind === 'junction') {
          await files.rename(f.directory, f.directory + '-saved')
          await files.symlink(f.directory + '-saved', f.directory, process.platform === 'win32' ? 'junction' : 'dir')
        }
        bytes = await files.readFile(f.filename); names = await files.readdir(f.directory)
      })
      await expect(createChapterProcessor(userData, f.repository.chapters, workerFile, { runWorker: runner })(f.job, context))
        .rejects.toMatchObject({ code: 'STORAGE_FAILED' })
      expect(f.data()).toEqual(before); expect(context.enterCommit).not.toHaveBeenCalled()
      expect((await files.readFile(f.filename)).equals(bytes!)).toBe(true); expect(await files.readdir(f.directory)).toEqual(names)
      if (kind === 'owner' || kind === 'intent') expect(await files.readFile(path.join(f.directory,
        kind === 'owner' ? 'import.owner.json' : 'import.pending.json'), 'utf8')).toBe('unknown control bytes')
    })

  it.each(['extra', 'id', 'hash', 'version', 'length', 'outline', 'proof-shape', 'proof-identity'])
    ('在 Main 重新验证线程结果 %s 损坏，保持旧目录', async (kind) => {
      const f = await fixture(); f.seed(); const before = f.data(), context = execution()
      const runner: typeof runChapterWorker = async (...args) => {
        const result = await runChapterWorker(...args)
        const changes: Record<string, unknown> = {
          extra: { ...result, body: 'private text' }, id: { ...result, bookId: randomUUID() }, hash: { ...result, contentHash: 'f'.repeat(64) },
          version: { ...result, outline: { ...result.outline, ruleVersion: 2 } },
          length: { ...result, outline: { ...result.outline, contentLength: result.outline.contentLength + 1, chapters: [] } },
          outline: { ...result, outline: { ...result.outline, chapters: result.outline.chapters.map((chapter) => ({ ...chapter, end: chapter.start })) } },
          'proof-shape': { ...result, source: { ...result.source, ino: '01' } },
          'proof-identity': { ...result, source: { ...result.source, ino: String(BigInt(result.source.ino) + 1n) } },
        }
        return changes[kind] as ChapterWorkerResult
      }
      await expect(createChapterProcessor(userData, f.repository.chapters, workerFile, { runWorker: runner })(f.job, context))
        .rejects.toMatchObject({ code: 'STORAGE_FAILED' })
      expect(context.enterCommit).not.toHaveBeenCalled(); expect(f.data()).toEqual(before)
    })

  it('提交门禁拒绝后保留旧目录，计算完成不等于已提交', async () => {
    const f = await fixture(); f.seed(); const before = f.data(), context = execution({ enterCommit: vi.fn(() => false) })
    await expect(createChapterProcessor(userData, f.repository.chapters, workerFile)(f.job, context)).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(context.enterCommit).toHaveBeenCalledOnce(); expect(context.enterFinalize).not.toHaveBeenCalled(); expect(f.data()).toEqual(before)
    expect(threads.exited).toBe(1)
  })

  it.each(['facts', 'file', 'marker', 'generation'])('enterCommit 同步通知重入 %s 后再次复核，不发布迟到目录', async (kind) => {
    const f = await fixture(), coordinator = tasks(), id = randomUUID(); let changed: ReturnType<typeof f.data> | undefined
    const unsubscribe = coordinator.subscribe((snapshots) => {
      if (changed || snapshots.find((snapshot) => snapshot.id === id)?.phase !== 'committing') return
      if (kind === 'facts') f.db.prepare('UPDATE books SET content_hash = ?').run('f'.repeat(64))
      if (kind === 'file') fs.writeFileSync(f.filename, '外部重入正文')
      if (kind === 'marker') fs.writeFileSync(path.join(f.directory, 'import.pending.json'), 'unfinished')
      if (kind === 'generation') f.seed()
      changed = f.data()
    })
    coordinator.enqueue({ id, type: 'analyze', execute: (context) => createChapterProcessor(userData, f.repository.chapters, workerFile)(f.job, context) })
    try { await terminal(coordinator, id, 'failed') } finally { unsubscribe() }
    expect(changed).toBeDefined(); expect(f.data()).toEqual(changed); expect(threads.exited).toBe(1)
  })

  it.each(['chapter-upsert', 'analysis-update'])('%s 故障整体回滚旧目录、隐藏、批注和代次，重试可完成', async (stage) => {
    const f = await fixture(), originalOutline = analyzeTxtChapters(text)
    f.seed({ ...originalOutline, chapters: originalOutline.chapters.map((chapter) => ({ ...chapter, title: chapter.title + '旧' })) })
    const chapter = f.page().items[1]
    f.db.prepare(`INSERT INTO annotations (id, book_id, kind, chapter_id, locator_schema_version, locator_format,
      start_locator_json, created_at, updated_at) VALUES ('bookmark', ?, 'bookmark', ?, 1, 'txt', ?, ?, ?)`)
      .run(f.book.id, chapter.id, JSON.stringify(chapter.start), now, now)
    f.repository.chapters.hideChapter({ bookId: f.book.id, contentHash: f.book.contentHash, chapterId: chapter.id,
      expectedRevision: 0, expectedGeneration: f.repository.chapters.getSnapshot(f.book.id).analysis!.generation })
    const before = f.data(), beforeState = f.repository.chapters.getSnapshot(f.book.id)
    f.db.exec(stage === 'chapter-upsert'
      ? "CREATE TRIGGER fault BEFORE INSERT ON chapters WHEN NEW.sort_order = 1 BEGIN SELECT RAISE(ABORT, 'fault'); END"
      : "CREATE TRIGGER fault BEFORE UPDATE ON chapter_analyses BEGIN SELECT RAISE(ABORT, 'fault'); END")
    await expect(createChapterProcessor(userData, f.repository.chapters, workerFile)(f.job, execution())).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    expect(f.data()).toEqual(before); expect(f.repository.chapters.getSnapshot(f.book.id)).toEqual(beforeState)
    f.db.exec('DROP TRIGGER fault')
    await createChapterProcessor(userData, f.repository.chapters, workerFile)(f.job, execution())
    expect(f.repository.chapters.getSnapshot(f.book.id).analysis?.generation).not.toBe(beforeState.analysis?.generation)
    expect(f.page().items[1]).toMatchObject({ id: chapter.id, hidden: true, title: originalOutline.chapters[1].title })
    expect(f.data().annotations).toEqual(before.annotations)
  })

  it('首次完成状态写入故障不留半份章节，移除故障后可以重试', async () => {
    const f = await fixture(), before = f.data()
    f.db.exec("CREATE TRIGGER fault BEFORE INSERT ON chapter_analyses BEGIN SELECT RAISE(ABORT, 'fault'); END")
    await expect(createChapterProcessor(userData, f.repository.chapters, workerFile)(f.job, execution())).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    expect(f.data()).toEqual(before); f.db.exec('DROP TRIGGER fault')
    await createChapterProcessor(userData, f.repository.chapters, workerFile)(f.job, execution())
    expect(f.repository.chapters.getSnapshot(f.book.id).state).toBe('ready')
  })

  it.each(['cancel', 'shutdown'])('真实计算期 %s 等待实际线程退出后结束，旧目录保持可重试', async (mode) => {
    const f = await fixture('body\n'.repeat(1_000_000)); f.seed()
    const before = f.data(), coordinator = tasks(), id = randomUUID()
    let computing = false, activeAtCancellation = 0, exitAtShutdown: number | undefined
    let shutdown: ReturnType<TaskCoordinator['beginShutdown']> | undefined
    const unsubscribe = coordinator.subscribe((snapshots) => {
      const current = snapshots.find((snapshot) => snapshot.id === id)
      if (computing || current?.state !== 'running' || current.completedUnits <= f.book.contentLength ||
        current.completedUnits >= (current.totalUnits ?? 0)) return
      computing = true; activeAtCancellation = threads.active
      if (mode === 'shutdown') shutdown = coordinator.beginShutdown().then((report) => { exitAtShutdown = threads.exited; return report })
      else coordinator.cancel(id)
    })
    coordinator.enqueue({ id, type: 'analyze', execute: (context) => createChapterProcessor(userData, f.repository.chapters, workerFile)(f.job, context) })
    try { await terminal(coordinator, id, 'cancelled'); if (shutdown) await shutdown } finally { unsubscribe() }
    expect(computing).toBe(true); expect(activeAtCancellation).toBe(1); expect(threads.active).toBe(0); expect(threads.exited).toBe(1)
    if (mode === 'shutdown') expect(exitAtShutdown).toBe(1)
    expect(f.data()).toEqual(before)
    await createChapterProcessor(userData, f.repository.chapters, workerFile)(f.job, execution())
    expect(f.repository.chapters.getSnapshot(f.book.id).state).toBe('ready')
  }, 30_000)

  it('关键提交阶段拒绝取消，退出等待提交和处理器完成，实际退出早于事务', async () => {
    const f = await fixture(), coordinator = tasks(), id = randomUUID(), events: string[] = []
    let shutdown: ReturnType<TaskCoordinator['beginShutdown']> | undefined, cancelAccepted: boolean | undefined
    const replace = f.repository.chapters.replace.bind(f.repository.chapters)
    vi.spyOn(f.repository.chapters, 'replace').mockImplementation((...args) => {
      expect(threads.exited).toBe(1); expect(threads.active).toBe(0)
      expect(events).toEqual(['committing']); events.push('replace'); return replace(...args)
    })
    const unsubscribe = coordinator.subscribe((snapshots) => {
      const current = snapshots.find((snapshot) => snapshot.id === id)
      if (current?.phase === 'committing' && !shutdown) {
        events.push('committing'); cancelAccepted = coordinator.cancel(id)
        shutdown = coordinator.beginShutdown().then((report) => { events.push('shutdown'); return report })
      }
    })
    coordinator.enqueue({ id, type: 'analyze', execute: async (context) => {
      await createChapterProcessor(userData, f.repository.chapters, workerFile)(f.job, context)
      expect(context.signal.aborted).toBe(false); expect(coordinator.cancel(id)).toBe(false); events.push('returned')
    } })
    try { await terminal(coordinator, id, 'succeeded'); await shutdown } finally { unsubscribe() }
    expect(cancelAccepted).toBe(false); expect(events).toEqual(['committing', 'replace', 'returned', 'shutdown'])
    expect(f.repository.chapters.getSnapshot(f.book.id).state).toBe('ready')
  })

  it('等待另一个真实 SQLite 写锁期间正文被改写，取得锁后拒绝提交并保留旧目录', async () => {
    const f = await fixture(); f.seed(); const before = f.data(), context = execution()
    let lockWaitMs = 0, guardedAfterLock = false
    const control = new Int32Array(new SharedArrayBuffer(4))
    const locker = new Worker(`const { workerData:d, parentPort:p } = require('node:worker_threads');
      const { DatabaseSync } = require('node:sqlite'); const { writeFileSync } = require('node:fs');
      const flags = new Int32Array(d.control); const db = new DatabaseSync(d.database);
      db.exec('PRAGMA busy_timeout = 3000; BEGIN IMMEDIATE'); p.postMessage('locked');
      Atomics.wait(flags, 0, 0); Atomics.wait(flags, 0, 1, 100);
      writeFileSync(d.filename, 'changed while waiting for SQLite');
      db.exec('COMMIT'); db.close(); p.close();`, { eval: true,
      workerData: { database: f.connection.filename, filename: f.filename, control: control.buffer } })
    const exited = new Promise<void>((resolve, reject) => { locker.once('error', reject); locker.once('exit', (code) => code === 0 ? resolve() : reject(new Error('locker failed'))) })
    await new Promise<void>((resolve, reject) => { locker.once('message', () => resolve()); locker.once('error', reject) })
    const replace = f.repository.chapters.replace.bind(f.repository.chapters)
    vi.spyOn(f.repository.chapters, 'replace').mockImplementation((input, guard) => {
      // Wake the independent writer at the boundary. BEGIN IMMEDIATE must wait
      // for its transaction; the capability must be checked after obtaining it.
      expect(guard).toBeTypeOf('function')
      const start = performance.now()
      Atomics.store(control, 0, 1); Atomics.notify(control, 0)
      return replace(input, () => {
        lockWaitMs = performance.now() - start; guardedAfterLock = f.db.isTransaction
        guard!()
      })
    })
    try {
      await expect(createChapterProcessor(userData, f.repository.chapters, workerFile)(f.job, context)).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
      expect(f.data()).toEqual(before); expect(context.enterCommit).toHaveBeenCalledOnce(); expect(context.enterFinalize).not.toHaveBeenCalled()
      expect(guardedAfterLock).toBe(true); expect(lockWaitMs).toBeGreaterThanOrEqual(40)
      expect(await files.readFile(f.filename, 'utf8')).toBe('changed while waiting for SQLite')
    } finally { Atomics.store(control, 0, 1); Atomics.notify(control, 0); await exited }
  })

  it('测试显式注册的队列失败保留持久待办，重启队列成功仅确认 analyze，正文仍可读', async () => {
    const { repository } = database(), first = tasks(), source = path.join(root, 'source.txt')
    await files.writeFile(source, text)
    const queue = new PostImportQueue(userData, repository.library, first)
    queue.register('analyze', createChapterProcessor(userData, repository.chapters, path.join(root, 'missing-worker.cjs')))
    const service = new BookImportService(userData, repository.library, queue), book = await service.import(source)
    await vi.waitFor(() => expect(first.list()[0]?.state).toBe('failed'), { timeout: 30_000 })
    expect((await service.read(book.id)).text).toBe(text)
    expect((await readPostImportWork(userData, book))?.pending).toEqual(['analyze', 'index'])
    expect(repository.chapters.getSnapshot(book.id).analysis).toBeNull()
    await first.beginShutdown()
    const second = tasks(), resumed = new PostImportQueue(userData, repository.library, second)
    resumed.register('analyze', createChapterProcessor(userData, repository.chapters, workerFile))
    await resumed.resume(); await vi.waitFor(() => expect(second.list()[0]?.state).toBe('succeeded'), { timeout: 30_000 })
    expect((await readPostImportWork(userData, book))?.pending).toEqual(['index'])
    expect(repository.chapters.getSnapshot(book.id)).toMatchObject({ state: 'ready', analysis: { chapterCount: 3 } })
    expect((await service.read(book.id)).text).toBe(text); expect(await resumed.dispatch(book)).toEqual([])
    expect((await files.readFile(source, 'utf8'))).toBe(text)
  })
})
