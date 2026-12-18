// @vitest-environment node
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTestDatabase } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { registerIpcHandlers } from '../../src/main/ipc/register-ipc'
import { trustIpcWebContents } from '../../src/main/ipc/trusted-sender'
import { BookImportService } from '../../src/main/services/book-import-service'
import type { PostImportQueue } from '../../src/main/services/import/post-processing-queue'
import { V1_IPC_CHANNELS } from '../../src/shared/ipc'
import { IPC_CHANNELS } from '../../src/shared/ipc-contract'

const { purgeBook, trashPage } = V1_IPC_CHANNELS.library
const handlers = vi.hoisted(() => new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>())

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => Promise<unknown>) => handlers.set(channel, handler),
    removeHandler: (channel: string) => handlers.delete(channel),
  },
  dialog: {},
}))

const deletedAt = '2026-12-18T03:00:00.000Z'
const cleanups: Array<() => void> = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
  expect(handlers.size).toBe(0)
})

async function exists(target: string): Promise<boolean> {
  try { await access(target); return true } catch { return false }
}

function register(root: string, repositories?: Parameters<typeof registerIpcHandlers>[1]) {
  const frame = { url: 'http://localhost:15231/reader' }
  const sender = { mainFrame: frame }
  const event = { sender, senderFrame: frame }
  const revoke = trustIpcWebContents(sender as never, {
    mainBundleDirectory: path.resolve('.vite/build'), rendererName: 'main_window', devServerUrl: frame.url,
  })
  const cancelForTrash = vi.fn()
  const onTrashed = vi.fn()
  const postImportQueue = { cancelForTrash } as unknown as PostImportQueue
  const dispose = registerIpcHandlers(root, repositories, postImportQueue, undefined, undefined, onTrashed)
  cleanups.push(revoke, dispose)
  return {
    dispose, event, frame, cancelForTrash, onTrashed,
    invoke: (channel: string, ...args: unknown[]) => handlers.get(channel)!(event, ...args),
  }
}

describe('彻底删除 IPC', () => {
  it('拒绝未确认、伪造来源或过期时间戳，确认后彻底清除内部数据且保留用户原始文件', async () => {
    const fixture = createTestDatabase()
    cleanups.push(fixture.dispose)
    const userData = path.join(fixture.directory, 'user-data')
    await mkdir(userData, { recursive: true })
    const source = path.join(fixture.directory, '原稿.txt')
    await writeFile(source, '原文不可被彻底删除触碰。', 'utf8')

    const context = createSqliteRepositoryContext(fixture.connection, () => deletedAt)
    const importer = new BookImportService(userData, context.library)
    const book = await importer.import(source)
    const searchCache = path.join(userData, 'search-cache', `${book.id}.sqlite`)
    await mkdir(path.dirname(searchCache), { recursive: true })
    await writeFile(searchCache, Buffer.from('cache-bytes'))

    const { invoke, event, frame, cancelForTrash, onTrashed, dispose } = register(userData, context)

    // 在架书籍不允许彻底删除
    expect(await invoke(purgeBook, { bookId: book.id, deletedAt, confirmed: true }))
      .toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })

    const soft = await invoke(IPC_CHANNELS.deleteBook, book.id)
    expect(soft).toEqual({ ok: true, value: { bookId: book.id, deletedAt } })
    cancelForTrash.mockClear()
    onTrashed.mockClear()

    // 拒绝未确认、非受信子帧、额外字段、过期删除时间
    const nonEnumerable = Object.defineProperty({ bookId: book.id, deletedAt }, 'confirmed', { value: true, enumerable: false })
    expect(await invoke(purgeBook, { bookId: book.id, deletedAt, confirmed: false }))
      .toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
    expect(await invoke(purgeBook, nonEnumerable))
      .toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
    expect(await invoke(purgeBook, { bookId: book.id, deletedAt, confirmed: true, path: '/private' }))
      .toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
    expect(await handlers.get(purgeBook)!({ ...event, senderFrame: { ...frame } }, { bookId: book.id, deletedAt, confirmed: true }))
      .toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
    expect(await invoke(purgeBook, { bookId: book.id, deletedAt: '2026-12-17T00:00:00.000Z', confirmed: true }))
      .toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
    expect(await exists(path.join(userData, 'books', book.id, 'content.txt'))).toBe(true)

    // 明确确认后彻底删除
    const confirmed = { bookId: book.id, deletedAt, confirmed: true as const }
    expect(await invoke(purgeBook, confirmed)).toEqual({ ok: true, value: { bookId: book.id, deletedAt } })
    expect(cancelForTrash).toHaveBeenCalledWith(book.id)
    expect(onTrashed).toHaveBeenCalledWith(book.id)
    expect(await invoke(trashPage, { cursor: null, pageSize: 10 })).toEqual({ ok: true, value: { items: [], nextCursor: null } })
    expect(await exists(path.join(userData, 'books', book.id))).toBe(false)
    expect(await exists(searchCache)).toBe(false)
    expect(await readFile(source, 'utf8')).toBe('原文不可被彻底删除触碰。')

    // 重复彻底删除返回 NOT_FOUND，注销后返回 CANCELLED
    expect(await invoke(purgeBook, confirmed)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
    const handler = handlers.get(purgeBook)!
    dispose()
    expect(handlers.has(purgeBook)).toBe(false)
    expect(await handler(event, confirmed)).toMatchObject({ ok: false, error: { code: 'CANCELLED' } })
  })

  it('旧 JSON 书库返回 UNSUPPORTED_FORMAT', async () => {
    const fixture = createTestDatabase()
    cleanups.push(fixture.dispose)
    const { invoke } = register(fixture.directory)
    expect(await invoke(purgeBook, {
      bookId: '11111111-1111-4111-8111-111111111111',
      deletedAt,
      confirmed: true,
    })).toMatchObject({ ok: false, error: { code: 'UNSUPPORTED_FORMAT' } })
  })
})
