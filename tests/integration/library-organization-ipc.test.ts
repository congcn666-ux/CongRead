// @vitest-environment node
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTestDatabase } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { registerIpcHandlers } from '../../src/main/ipc/register-ipc'
import { trustIpcWebContents } from '../../src/main/ipc/trusted-sender'
import { AppError } from '../../src/main/services/errors'
import { V1_IPC_CHANNELS } from '../../src/shared/ipc'
import { IPC_CHANNELS } from '../../src/shared/ipc-contract'
import type { Book } from '../../src/shared/models'

const { library } = V1_IPC_CHANNELS
const handlers = vi.hoisted(() => new Map<string, (event: unknown, request: unknown) => Promise<unknown>>())
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, request: unknown) => Promise<unknown>) => handlers.set(channel, handler),
    removeHandler: (channel: string) => handlers.delete(channel),
  },
  dialog: {},
}))

const now = '2026-12-17T00:00:00.000Z'
const book: Book = {
  id: '11111111-1111-4111-8111-111111111111',
  title: '长夜',
  originalFileName: '长夜.txt',
  originalPath: 'C:\\Books\\长夜.txt',
  sourceEncoding: 'utf-8',
  contentHash: 'a'.repeat(64),
  contentLength: 10,
  importedAt: now,
  lastReadAt: now,
  progress: { anchorOffset: 3, percentage: 30, updatedAt: now },
}
const other = { ...book, id: '22222222-2222-4222-8222-222222222222', title: '山林', contentHash: 'b'.repeat(64) }
const page = { cursor: null, pageSize: 1 }
const cleanups: Array<() => void> = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
  expect(handlers.size).toBe(0)
})

function register(root: string, repositories?: Parameters<typeof registerIpcHandlers>[1]) {
  const frame = { url: 'http://localhost:15231/reader' }
  const sender = { mainFrame: frame }
  const event = { sender, senderFrame: frame }
  const revoke = trustIpcWebContents(sender as never, {
    mainBundleDirectory: path.resolve('.vite/build'), rendererName: 'main_window', devServerUrl: frame.url,
  })
  const committed = vi.fn()
  const dispose = registerIpcHandlers(root, repositories, undefined, undefined, committed)
  cleanups.push(revoke, dispose)
  return { dispose, event, frame, revoke, committed, invoke: (channel: string, input: unknown) => handlers.get(channel)!(event, input) }
}

async function setup() {
  const fixture = createTestDatabase()
  cleanups.push(fixture.dispose)
  const context = createSqliteRepositoryContext(fixture.connection, () => now)
  await context.library.add(book)
  await context.library.add(other)
  return { fixture, context, ...register(fixture.directory, context) }
}

describe('书架组织 IPC', () => {
  it('提交后仅通知受影响的书籍，重复提交和冲突不通知', async () => {
    const { context, invoke, committed } = await setup()
    const tag = context.tags.create('Tag')
    context.tags.create('占用')
    context.tags.setForBook(other.id, [tag.id])
    const request = { bookId: book.id, status: 'finished', tagIds: [tag.id] }
    await invoke(library.organize, request)
    await invoke(library.organize, request)
    await invoke(library.saveTag, tag)
    await invoke(library.saveTag, { id: tag.id, name: '占用' })
    expect(committed.mock.calls).toEqual([[book.id]])
    await invoke(library.organize, { ...request, status: 'unread' })
    expect(committed.mock.calls).toEqual([[book.id], [book.id]])
    for (const action of [() => invoke(library.saveTag, { id: tag.id, name: 'tag' }),
      () => invoke(library.deleteTag, { id: tag.id })]) {
      committed.mockClear()
      await action()
      expect(committed.mock.calls.flat().sort()).toEqual([book.id, other.id])
    }
  })

  it('按 ID 分页读取书架和标签，返回规范化名称，重命名后游标仍可继续', async () => {
    const { context, invoke } = await setup()
    const tag = context.tags.create('文学')
    const second = context.tags.create('历史')
    const [firstById, secondById] = [tag, second].sort((a, b) => a.id < b.id ? -1 : 1)
    expect(await invoke(library.tagPage, page)).toEqual({ ok: true, value: { items: [firstById], nextCursor: firstById.id } })

    const longName = `${'🚀'.repeat(99)}é`
    expect(await invoke(library.saveTag, { id: firstById.id, name: `  ${'🚀'.repeat(99)}e\u0301  ` }))
      .toEqual({ ok: true, value: { ...firstById, name: longName } })
    expect(await invoke(library.tagPage, { ...page, cursor: firstById.id }))
      .toEqual({ ok: true, value: { items: [secondById], nextCursor: null } })
    expect(await invoke(library.saveTag, { id: null, name: secondById.name }))
      .toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
    expect(await invoke(library.saveTag, { id: null, name: '　哲学　' }))
      .toMatchObject({ ok: true, value: { id: expect.any(String), name: '哲学' } })

    expect(await invoke(library.shelfPage, page)).toEqual({ ok: true, value: {
      items: [{ id: book.id, title: book.title, author: null, status: 'reading', importedAt: now, lastReadAt: now,
        percentage: 30, tagIds: [] }], nextCursor: book.id,
    } })
    expect(await invoke(library.shelfPage, { ...page, cursor: book.id }))
      .toMatchObject({ ok: true, value: { items: [{ id: other.id }], nextCursor: null } })
    await context.books.softDelete(other.id)
    expect(await invoke(library.shelfPage, { ...page, cursor: book.id })).toEqual({ ok: true, value: { items: [], nextCursor: null } })
    expect(await invoke(library.organize, { bookId: other.id, status: 'unread', tagIds: [] }))
      .toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
  })

  it('回收站通过独立 IPC 分页，仅返回软删除的书籍摘要', async () => {
    const { context, invoke, committed } = await setup()
    expect(await invoke(library.trashPage, page)).toEqual({ ok: true, value: { items: [], nextCursor: null } })
    await context.books.softDelete(book.id)
    expect(await invoke(library.trashPage, page)).toEqual({ ok: true, value: {
      items: [{ id: book.id, title: book.title, author: null, deletedAt: now }], nextCursor: null,
    } })
    const afterBook = `${now}|${book.id}`
    expect(await invoke(library.trashPage, { ...page, cursor: afterBook })).toEqual({ ok: true, value: { items: [], nextCursor: null } })
    expect(await invoke(library.trashPage, { ...page, cursor: book.id })).toMatchObject({ error: { code: 'INVALID_REQUEST' } })
    expect(committed).not.toHaveBeenCalled()
  })

  it('恢复 IPC 拒绝过期请求，仅在还原成功后通知书籍变更', async () => {
    const { invoke, committed } = await setup()
    const request = { bookId: book.id, deletedAt: now }
    const deletion = await invoke(IPC_CHANNELS.deleteBook, book.id)
    expect(deletion).toEqual({ ok: true, value: request })

    expect(await invoke(library.restoreBook, { ...request, deletedAt: '2026-12-16T00:00:00.000Z' }))
      .toEqual({ ok: false, error: { code: 'INVALID_REQUEST', message: '恢复请求无效或已过期，请刷新回收站后重试。' } })
    expect(committed).not.toHaveBeenCalled()
    expect(await invoke(library.trashPage, page)).toMatchObject({ ok: true, value: { items: [{ id: book.id }] } })

    expect(await invoke(library.restoreBook, (deletion as { value: unknown }).value)).toEqual({ ok: true, value: request })
    expect(await invoke(library.trashPage, page)).toEqual({ ok: true, value: { items: [], nextCursor: null } })
    expect(await invoke(library.shelfPage, page)).toMatchObject({ ok: true, value: { items: [{ id: book.id }] } })
    expect(committed.mock.calls).toEqual([[book.id]])
  })

  it('恢复 IPC 返回内容重复的提示，不暴露仓储错误文本', async () => {
    const { context, invoke, committed } = await setup()
    const restore = vi.spyOn(context.libraryOrganization, 'restoreBook').mockImplementationOnce(() => {
      throw new AppError('DUPLICATE_BOOK', 'private SQLite details')
    })
    try {
      expect(await invoke(library.restoreBook, { bookId: book.id, deletedAt: now }))
        .toEqual({ ok: false, error: { code: 'CONFLICT', message: '书架中已有内容相同的书籍，无法恢复。' } })
      expect(committed).not.toHaveBeenCalled()
    } finally {
      restore.mockRestore()
    }
  })

  it('原子保存状态与标签，删除公用标签后两本书保留，清空标签与进度独立并可跨重启读取', async () => {
    const { context, fixture, dispose, invoke } = await setup()
    const tag = context.tags.create('文学')
    const shared = context.tags.create('公用')
    context.tags.setForBook(other.id, [shared.id])
    const before = await context.books.get(book.id)
    const update = { bookId: book.id, status: 'finished', tagIds: [tag.id, shared.id] }
    expect(await invoke(library.organize, update)).toEqual({ ok: true, value: { ...update, tagIds: [...update.tagIds].sort() } })
    expect(await invoke(library.deleteTag, { id: shared.id })).toEqual({ ok: true, value: { deleted: true } })
    expect(await invoke(library.deleteTag, { id: shared.id })).toEqual({ ok: true, value: { deleted: false } })
    expect(await invoke(library.shelfPage, { cursor: null, pageSize: 2 })).toMatchObject({ ok: true, value: {
      items: [{ id: book.id, status: 'finished', tagIds: [tag.id] }, { id: other.id, status: 'reading', tagIds: [] }], nextCursor: null,
    } })
    expect(await invoke(library.organize, { ...update, tagIds: [] }))
      .toEqual({ ok: true, value: { ...update, tagIds: [] } })
    dispose()

    const reopened = createSqliteRepositoryContext(fixture.connection.open(), () => now)
    expect(await reopened.books.get(book.id)).toEqual({ ...before, book: { ...before.book, status: 'finished' } })
    expect((await reopened.library.getSearchSnapshot(book.id)).book.tagIds).toEqual([])
    expect(reopened.tags.list()).toEqual([tag])
  })

  it('标签正在变更或插入失败时都回滚状态、原有关联与进度，修复后可重试', async () => {
    const { context, fixture, invoke } = await setup()
    const original = context.tags.create('原标签')
    const replacement = context.tags.create('新标签')
    context.tags.setForBook(book.id, [original.id])
    const before = await invoke(library.shelfPage, page)
    const update = { bookId: book.id, status: 'finished', tagIds: [replacement.id] }
    expect(await invoke(library.organize, { ...update, tagIds: ['missing-tag'] }))
      .toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
    expect(await invoke(library.shelfPage, page)).toEqual(before)

    fixture.connection.database.exec(`CREATE TRIGGER fail_tag_link BEFORE INSERT ON book_tags
      BEGIN SELECT RAISE(ABORT, 'private SQLite failure'); END`)
    expect(await invoke(library.organize, update)).toEqual({ ok: false, error: {
      code: 'STORAGE_FAILED', message: expect.not.stringContaining('private SQLite failure'),
    } })
    expect(await invoke(library.shelfPage, page)).toEqual(before)
    fixture.connection.database.exec('DROP TRIGGER fail_tag_link')
    expect(await invoke(library.organize, update)).toEqual({ ok: true, value: update })
  })

  it('所有通道拒绝非受信子帧与额外字段，并在注销后拒绝执行', async () => {
    const { context, dispose, event, frame } = await setup()
    const tag = context.tags.create('保留')
    const requests = [
      [library.shelfPage, page],
      [library.trashPage, page],
      [library.restoreBook, { bookId: book.id, deletedAt: now }],
      [library.tagPage, page],
      [library.organize, { bookId: book.id, status: 'finished', tagIds: [tag.id] }],
      [library.saveTag, { id: null, name: '新增' }],
      [library.deleteTag, { id: tag.id }],
    ] as const
    const calls = requests.map(([channel, request]) => ({ channel, request, invoke: handlers.get(channel)! }))
    const original = await context.library.getSearchSnapshot(book.id)
    for (const { request, invoke } of calls) {
      expect(await invoke({ ...event, senderFrame: { ...frame } }, request)).toMatchObject({ error: { code: 'PERMISSION_DENIED' } })
      expect(await invoke(event, { ...request, path: '/private' })).toMatchObject({ error: { code: 'INVALID_REQUEST' } })
    }
    expect(context.tags.list()).toEqual([tag])
    expect(await context.library.getSearchSnapshot(book.id)).toEqual(original)
    dispose()
    for (const { channel, request, invoke } of calls) {
      expect(handlers.has(channel)).toBe(false)
      expect(await invoke(event, request)).toMatchObject({ error: { code: 'CANCELLED' } })
    }
  })

  it('旧 JSON 书库明确返回不支持，旧书架接口仍可用', async () => {
    const fixture = createTestDatabase()
    cleanups.push(fixture.dispose)
    const { invoke } = register(fixture.directory)
    expect(await invoke(library.shelfPage, page)).toMatchObject({ error: { code: 'UNSUPPORTED_FORMAT' } })
    expect(await invoke(library.trashPage, page)).toMatchObject({ error: { code: 'UNSUPPORTED_FORMAT' } })
    expect(await invoke(library.restoreBook, { bookId: book.id, deletedAt: now })).toMatchObject({ error: { code: 'UNSUPPORTED_FORMAT' } })
    expect(await invoke('library:list', undefined)).toEqual({ ok: true, value: [] })
  })
})
