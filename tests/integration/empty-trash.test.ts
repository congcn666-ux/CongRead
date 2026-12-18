// @vitest-environment node
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTestDatabase } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { registerIpcHandlers } from '../../src/main/ipc/register-ipc'
import { trustIpcWebContents } from '../../src/main/ipc/trusted-sender'
import { BookImportService } from '../../src/main/services/book-import-service'
import { TaskCoordinator } from '../../src/main/services/tasks/coordinator'
import { EmptyTrashService } from '../../src/main/services/trash/empty-trash-service'
import { TrashPurgeService } from '../../src/main/services/trash/purge-service'
import type { TaskSnapshot } from '../../src/shared/domain'
import { V1_IPC_CHANNELS, type EmptyTrashStatus } from '../../src/shared/ipc'

const { emptyTrash, emptyTrashStatus, trashPage } = V1_IPC_CHANNELS.library
const handlers = vi.hoisted(() => new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>())

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => Promise<unknown>) => handlers.set(channel, handler),
    removeHandler: (channel: string) => handlers.delete(channel),
  },
  dialog: {},
}))

const cleanups: Array<() => void | Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  expect(handlers.size).toBe(0)
})

async function exists(target: string): Promise<boolean> {
  try { await access(target); return true } catch { return false }
}

function waitTerminal(coordinator: TaskCoordinator, taskId: string): Promise<TaskSnapshot> {
  return new Promise(resolve => {
    const check = (snapshots: readonly TaskSnapshot[]) => {
      const task = snapshots.find(item => item.id === taskId)
      if (task && task.finishedAt !== null) {
        unsubscribe()
        resolve(task)
      }
    }
    const unsubscribe = coordinator.subscribe(check)
  })
}

describe('F16-08 清空回收站可观察任务与逐本失败追溯', () => {
  it('逐本失败不影响其余项，准确记录逐本错误码与进度，原文件不受影响', async () => {
    const fixture = createTestDatabase()
    cleanups.push(fixture.dispose)
    const userData = path.join(fixture.directory, 'user-data')
    await mkdir(userData, { recursive: true })

    let tick = 0
    const context = createSqliteRepositoryContext(fixture.connection, () => new Date(Date.UTC(2026, 11, 18, 4, 0, tick++)).toISOString())
    const importer = new BookImportService(userData, context.library)
    const purgeService = new TrashPurgeService(userData, context.books)
    const coordinator = new TaskCoordinator()
    cleanups.push(() => coordinator.beginShutdown().then(() => undefined))

    const sources = ['甲书.txt', '乙书.txt', '丙书.txt'].map(name => path.join(fixture.directory, name))
    const contents = ['甲书正文', '乙书正文', '丙书正文']
    const books = []
    for (let i = 0; i < sources.length; i += 1) {
      await writeFile(sources[i], contents[i], 'utf8')
      const imported = await importer.import(sources[i])
      await importer.delete(imported.id)
      books.push(imported)
    }

    // 仅拦截第 2 本书（乙书）的数据库删除，验证第 1、3 本仍彻底删除且第 2 本完整回滚
    const failingId = books[1].id
    fixture.connection.database.exec(`CREATE TRIGGER fail_second_book BEFORE DELETE ON books
      WHEN OLD.id = '${failingId}'
      BEGIN SELECT RAISE(ABORT, 'C:\\private\\sqlite-secret'); END`)

    const observed: Array<{ state: string; completed: number; total: number | null }> = []
    const unsubscribe = coordinator.subscribe(snapshots => {
      for (const task of snapshots) {
        if (task.type === 'purge') observed.push({ state: task.state, completed: task.completedUnits, total: task.totalUnits })
      }
    })
    cleanups.push(unsubscribe)

    const emptyService = new EmptyTrashService({
      coordinator,
      listTrashPage: request => context.libraryOrganization.trashPage(request),
      purgeBook: async (bookId, deletedAt) => { await purgeService.purgeBook(bookId, deletedAt) },
    })

    const started = emptyService.start()
    expect(started.total).toBe(3)
    // 并发重复发起返回同一个活跃任务
    expect(emptyService.start().taskId).toBe(started.taskId)

    const terminal = await waitTerminal(coordinator, started.taskId)
    expect(terminal).toMatchObject({ type: 'purge', state: 'succeeded', completedUnits: 3, totalUnits: 3 })
    expect(observed.some(item => item.completed === 1 && item.total === 3)).toBe(true)
    expect(observed.some(item => item.completed === 2 && item.total === 3)).toBe(true)

    const finalStatus = emptyService.getStatus(started.taskId)!
    expect(finalStatus).toMatchObject({
      taskId: started.taskId,
      state: 'succeeded',
      total: 3,
      processed: 3,
      succeeded: 2,
      failed: 1,
      cancelled: 0,
    })
    expect(finalStatus.failures).toEqual([{
      bookId: failingId,
      title: '乙书',
      code: 'STORAGE_FAILED',
      message: expect.not.stringContaining('sqlite-secret'),
    }])

    expect(await exists(path.join(userData, 'books', books[0].id))).toBe(false)
    expect(await exists(path.join(userData, 'books', books[2].id))).toBe(false)
    expect(await readFile(path.join(userData, 'books', failingId, 'content.txt'), 'utf8')).toBe('乙书正文')
    expect(context.libraryOrganization.trashPage({ cursor: null, pageSize: 10 }).items.map(item => item.id)).toEqual([failingId])
    for (let i = 0; i < sources.length; i += 1) {
      expect(await readFile(sources[i], 'utf8')).toBe(contents[i])
    }
  })

  it('清空回收站任务支持中途取消，已删除项保留成果，剩余项安全留在回收站', async () => {
    const fixture = createTestDatabase()
    cleanups.push(fixture.dispose)
    const userData = path.join(fixture.directory, 'user-data')
    await mkdir(userData, { recursive: true })

    let tick = 0
    const context = createSqliteRepositoryContext(fixture.connection, () => new Date(Date.UTC(2026, 11, 18, 5, 0, tick++)).toISOString())
    const importer = new BookImportService(userData, context.library)
    const purgeService = new TrashPurgeService(userData, context.books)
    const coordinator = new TaskCoordinator()
    cleanups.push(() => coordinator.beginShutdown().then(() => undefined))

    const ids: string[] = []
    for (const name of ['第一本.txt', '第二本.txt', '第三本.txt']) {
      const source = path.join(fixture.directory, name)
      await writeFile(source, `内容-${name}`, 'utf8')
      const book = await importer.import(source)
      await importer.delete(book.id)
      ids.push(book.id)
    }

    let firstStarted!: () => void
    const firstEntered = new Promise<void>(resolve => { firstStarted = resolve })
    let releaseFirst!: () => void
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve })
    let calls = 0

    const emptyService = new EmptyTrashService({
      coordinator,
      listTrashPage: request => context.libraryOrganization.trashPage(request),
      purgeBook: async (bookId, deletedAt) => {
        calls += 1
        if (calls === 1) {
          firstStarted()
          await firstGate
        }
        await purgeService.purgeBook(bookId, deletedAt)
      },
    })

    const started = emptyService.start()
    await firstEntered
    expect(coordinator.cancel(started.taskId)).toBe(true)
    releaseFirst()

    const terminal = await waitTerminal(coordinator, started.taskId)
    expect(terminal.state).toBe('cancelled')

    const status = emptyService.getStatus(started.taskId)!
    expect(status).toMatchObject({
      taskId: started.taskId,
      state: 'cancelled',
      total: 3,
      processed: 1,
      succeeded: 1,
      failed: 0,
      cancelled: 2,
      failures: [],
    })
    expect(context.libraryOrganization.trashPage({ cursor: null, pageSize: 10 }).items).toHaveLength(2)
  })

  it('IPC 通道拒绝未确认请求与非受信来源，并通过统一协调器完成清空与状态查询', async () => {
    const fixture = createTestDatabase()
    cleanups.push(fixture.dispose)
    const userData = path.join(fixture.directory, 'user-data')
    await mkdir(userData, { recursive: true })
    const source = path.join(fixture.directory, '待清空.txt')
    await writeFile(source, '清空测试原文', 'utf8')

    const context = createSqliteRepositoryContext(fixture.connection, () => '2026-12-18T06:00:00.000Z')
    const importer = new BookImportService(userData, context.library)
    const book = await importer.import(source)
    await importer.delete(book.id)

    const coordinator = new TaskCoordinator()
    const frame = { url: 'http://localhost:15231/reader' }
    const sender = { mainFrame: frame }
    const event = { sender, senderFrame: frame }
    const revoke = trustIpcWebContents(sender as never, {
      mainBundleDirectory: path.resolve('.vite/build'), rendererName: 'main_window', devServerUrl: frame.url,
    })
    const dispose = registerIpcHandlers(userData, context, undefined, undefined, undefined, undefined, coordinator)
    cleanups.push(revoke, async () => { await coordinator.beginShutdown(); await dispose() })

    const invoke = (channel: string, payload: unknown) => handlers.get(channel)!(event, payload)
    expect(await invoke(emptyTrash, { confirmed: false })).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
    expect(await handlers.get(emptyTrash)!({ ...event, senderFrame: { ...frame } }, { confirmed: true }))
      .toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
    expect(await invoke(emptyTrashStatus, { taskId: 'missing-task' })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })

    const started = await invoke(emptyTrash, { confirmed: true }) as { ok: true; value: EmptyTrashStatus }
    expect(started.ok).toBe(true)
    const terminal = await waitTerminal(coordinator, started.value.taskId)
    expect(terminal.state).toBe('succeeded')

    const queried = await invoke(emptyTrashStatus, { taskId: started.value.taskId }) as { ok: true; value: EmptyTrashStatus }
    expect(queried).toEqual({
      ok: true,
      value: {
        taskId: started.value.taskId,
        state: 'succeeded',
        total: 1,
        processed: 1,
        succeeded: 1,
        failed: 0,
        cancelled: 0,
        failures: [],
      },
    })
    expect(await invoke(trashPage, { cursor: null, pageSize: 10 })).toEqual({ ok: true, value: { items: [], nextCursor: null } })
    expect(await readFile(source, 'utf8')).toBe('清空测试原文')
  })
})
