// @vitest-environment node
import * as files from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TxtFormatAdapter } from '../../src/main/formats'
import { BookImportService, type BookImportOptions } from '../../src/main/services/book-import-service'
import { recoverImports } from '../../src/main/services/import/recovery'
import { ImportWorkspace } from '../../src/main/services/import/workspace'
import { LibraryRepository } from '../../src/main/services/library-repository'
import { TaskCoordinator } from '../../src/main/services/tasks/coordinator'

let root: string, userData: string, source: string, library: LibraryRepository, service: BookImportService
beforeEach(async () => {
  root = await files.mkdtemp(path.join(os.tmpdir(), 'congread-cancel-')); userData = path.join(root, 'data'); source = path.join(root, 'source.txt')
  await files.writeFile(source, '可取消的正文\n'.repeat(12000))
  library = new LibraryRepository(userData); service = new BookImportService(userData, library)
})
afterEach(async () => { vi.restoreAllMocks(); await files.rm(root, { recursive: true, force: true }) })
async function expectClean() {
  expect(await library.list()).toEqual([])
  const remaining = await files.readdir(path.join(userData, 'books')).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []; throw error
  })
  expect(remaining).toEqual([])
  expect((await files.stat(source)).size).toBeGreaterThan(0)
}
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

describe('Main 导入取消与临界提交', () => {
  it('开始前取消不打开源或创建临时资产', async () => {
    const controller = new AbortController(); controller.abort()
    await expect(service.import(path.join(root, 'does-not-exist.txt'), { signal: controller.signal })).rejects.toMatchObject({ code: 'CANCELLED' })
    await expectClean()
    await expect(files.lstat(path.join(userData, 'books'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
  it.each(['digest', 'parse'] as const)('%s 阶段取消清理所有本项资产且不提交记录', async (phase) => {
    const controller = new AbortController(), progress: number[] = []
    const options: BookImportOptions = { signal: controller.signal, reportProgress: (event) => {
      if (event.phase === phase) { progress.push(event.completedBytes); controller.abort() }
    } }
    await expect(service.import(source, options)).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(progress.length).toBeGreaterThan(0)
    await expectClean()
  })
  it('适配器已写完两个资产后取消仍清理，不发布目录', async () => {
    const controller = new AbortController(), original = TxtFormatAdapter.prototype.import
    vi.spyOn(TxtFormatAdapter.prototype, 'import').mockImplementationOnce(async function (this: TxtFormatAdapter, input, context) {
      const parsed = await original.call(this, input, context)
      expect((await files.readdir(context.temporaryDirectory)).sort()).toEqual(['content.txt', 'import.owner.json', 'source.bin'])
      controller.abort(); return parsed
    })
    await expect(new BookImportService(userData, library).import(source, { signal: controller.signal })).rejects.toMatchObject({ code: 'CANCELLED' })
    await expectClean()
  })
  it('临界区准入被拒绝时不调用数据库写入，清理包含意图的目录', async () => {
    const add = vi.spyOn(library, 'add'), gate = vi.fn(() => false)
    await expect(service.import(source, { enterCommit: gate })).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(gate).toHaveBeenCalledOnce(); expect(add).not.toHaveBeenCalled()
    await expectClean()
  })
  it('清理失败时保留归属凭据，重启只清理未提交的本项副本', async () => {
    const controller = new AbortController()
    vi.spyOn(ImportWorkspace.prototype, 'cleanup').mockRejectedValueOnce(new Error('disk busy'))
    await expect(service.import(source, { signal: controller.signal, reportProgress: (event) => {
      if (event.phase === 'parse') controller.abort()
    } })).rejects.toMatchObject({ code: 'CANCELLED' })
    expect((await files.readdir(path.join(userData, 'books'))).length).toBe(1)
    expect(await recoverImports(userData, new LibraryRepository(userData))).toEqual({ recovered: 0, cleaned: 1 })
    await expectClean()
  })
  it('数据库写入中收到取消仍完成已进入临界区的原子发布', async () => {
    const controller = new AbortController(), add = library.add.bind(library), gate = vi.fn(() => true)
    vi.spyOn(library, 'add').mockImplementationOnce(async (book) => { controller.abort(); return add(book) })
    const book = await service.import(source, { signal: controller.signal, enterCommit: gate })
    expect(gate).toHaveBeenCalledOnce(); expect(controller.signal.aborted).toBe(true)
    expect((await service.read(book.id)).text).toBe(await files.readFile(source, 'utf8'))
    expect((await files.readdir(path.join(userData, 'books')))).toEqual([book.id])
  })
  it('进度按阶段单调且有界，不含原始路径或正文', async () => {
    const events: Parameters<NonNullable<BookImportOptions['reportProgress']>>[0][] = []
    await service.import(source, { reportProgress: (event) => events.push(event) })
    for (const phase of ['digest', 'parse'] as const) {
      const values = events.filter((event) => event.phase === phase)
      expect(values.length).toBeGreaterThan(0)
      expect(values.at(-1)!.completedBytes).toBe((await files.stat(source)).size)
      values.forEach((event, index) => {
        expect(Object.keys(event).sort()).toEqual(['completedBytes', 'phase', 'totalBytes'])
        expect(event.completedBytes).toBeGreaterThanOrEqual(values[index - 1]?.completedBytes ?? 0)
        expect(event.completedBytes).toBeLessThanOrEqual(event.totalBytes)
      })
    }
  })
  it('实际任务计算期取消等到清理结束再变为已取消', async () => {
    const coordinator = new TaskCoordinator(), cleanup = ImportWorkspace.prototype.cleanup, entered = deferred(), release = deferred()
    vi.spyOn(ImportWorkspace.prototype, 'cleanup').mockImplementationOnce(async function (this: ImportWorkspace) {
      entered.resolve(); await release.promise; await cleanup.call(this)
    })
    coordinator.enqueue({ id: 'cancel-import', type: 'import', execute: (context) => service.import(source, {
      signal: context.signal, enterCommit: context.enterCommit,
      reportProgress: (event) => { if (event.phase === 'parse') expect(coordinator.cancel('cancel-import')).toBe(true) },
    }) })
    await entered.promise
    expect(coordinator.get('cancel-import')).toMatchObject({ state: 'cancelling', phase: 'computing' })
    release.resolve()
    const report = await coordinator.beginShutdown()
    expect(report.snapshots).toMatchObject([{ state: 'cancelled' }])
    await expectClean()
  })
  it('实际任务提交期拒绝取消，退出等待发布完成后才释放存储', async () => {
    const coordinator = new TaskCoordinator(), add = library.add.bind(library), entered = deferred(), release = deferred()
    vi.spyOn(library, 'add').mockImplementationOnce(async (book) => { entered.resolve(); await release.promise; return add(book) })
    coordinator.enqueue({ id: 'commit-import', type: 'import', execute: (context) => service.import(source, {
      signal: context.signal, enterCommit: context.enterCommit,
    }) })
    await entered.promise
    expect(coordinator.get('commit-import')).toMatchObject({ state: 'running', phase: 'committing' })
    expect(coordinator.cancel('commit-import')).toBe(false)
    let settled = false
    const shutdown = coordinator.beginShutdown().then((report) => { settled = true; return report })
    await Promise.resolve(); expect(settled).toBe(false)
    release.resolve()
    expect((await shutdown).snapshots).toMatchObject([{ state: 'succeeded' }])
    const [book] = await library.list()
    expect((await service.read(book.id)).text).toBe(await files.readFile(source, 'utf8'))
  })
})
