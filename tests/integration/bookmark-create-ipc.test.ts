// @vitest-environment node
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { registerIpcHandlers } from '../../src/main/ipc/register-ipc'
import { trustIpcWebContents } from '../../src/main/ipc/trusted-sender'
import { AppError } from '../../src/main/services/errors'
import { BookmarkConflict } from '../../src/main/services/bookmark-excerpt'
import type { RepositoryContext } from '../../src/main/services/repository-contracts'
import type { CongReadApi } from '../../src/shared/ipc-contract'
import { V1_IPC_CHANNELS, type AnnotationCreateRequest, type AnnotationRecord, type AnnotationsListRequest, type BookmarkDeleteRequest } from '../../src/shared/ipc'
import { validateV1IpcRequest, validateV1IpcResponse } from '../../src/shared/validation'

const transport = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, input: unknown) => Promise<unknown>>(),
  invoke: vi.fn(), expose: vi.fn(),
}))
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, input: unknown) => Promise<unknown>) => transport.handlers.set(channel, handler),
    removeHandler: (channel: string) => transport.handlers.delete(channel),
  },
  dialog: {}, contextBridge: { exposeInMainWorld: transport.expose },
  ipcRenderer: { invoke: transport.invoke, on: vi.fn(), removeListener: vi.fn(), send: vi.fn() },
}))
await import('../../src/preload/index')
const api = (transport.expose.mock.calls[0][1] as CongReadApi).annotations
const channel = V1_IPC_CHANNELS.annotations.create
const listChannel = V1_IPC_CHANNELS.annotations.list
const deleteChannel = V1_IPC_CHANNELS.annotations.deleteBookmark
const request: AnnotationCreateRequest = { kind: 'bookmark', bookId: 'abc', start: { schemaVersion: 1, format: 'txt', offset: 2 },
  end: null, note: null, quote: null }
const record: AnnotationRecord = { ...request, id: 'abc-1', createdAt: '2026-12-07T00:00:00.000Z', updatedAt: '2026-12-07T00:00:00.000Z' }
const listedRecord: AnnotationRecord = { ...record, chapterId: null, chapterTitle: null, quote: '正文' }
const listRequest: AnnotationsListRequest = { bookId: 'abc', cursor: null, pageSize: 1 }
const mark: AnnotationRecord = { ...listedRecord, kind: 'highlight', end: { schemaVersion: 1, format: 'txt', offset: 4 } }
const markRequest: AnnotationCreateRequest = { ...request, kind: mark.kind, end: mark.end, quote: mark.quote, contentHash: 'a'.repeat(64) }
const version = { bookId: mark.bookId, annotationId: mark.id, expectedUpdatedAt: mark.updatedAt }
const edit = { ...version, kind: 'note', note: '私有笔记' } as const
const edited: AnnotationRecord = { ...mark, kind: edit.kind, note: edit.note, updatedAt: '2026-12-07T00:00:01.000Z' }
const cleanups: Array<() => void> = []
afterEach(() => {
  for (const dispose of cleanups.splice(0).reverse()) dispose()
  expect(transport.handlers.size).toBe(0)
  transport.invoke.mockReset()
})
function setup(useSqlite = true) {
  const frame = { url: 'http://localhost:15231/reader' }, sender = { mainFrame: frame }
  const event = { sender, senderFrame: frame }
  const revoke = trustIpcWebContents(sender as never, { mainBundleDirectory: path.resolve('.vite/build'),
    rendererName: 'main_window', devServerUrl: frame.url })
  const create = vi.fn<NonNullable<RepositoryContext['annotations']>['create']>(async () => listedRecord)
  const list = vi.fn<NonNullable<RepositoryContext['annotations']>['list']>(async () => ({ items: [listedRecord], nextCursor: null }))
  const deleteBookmark = vi.fn<NonNullable<RepositoryContext['annotations']>['deleteBookmark']>(() => true)
  const listMarks = vi.fn<NonNullable<RepositoryContext['annotations']>['listMarks']>(async () => ({ items: [mark], nextCursor: null }))
  const update = vi.fn<NonNullable<RepositoryContext['annotations']>['update']>(() => edited)
  const deleteMark = vi.fn<NonNullable<RepositoryContext['annotations']>['deleteMark']>(() => true)
  const dispose = registerIpcHandlers('unused', { library: {} as never, settings: {} as never, close: vi.fn(),
    ...(useSqlite ? { annotations: { create, list, deleteBookmark, listMarks, update, deleteMark } } : {}) })
  cleanups.push(revoke, dispose)
  const handler = transport.handlers.get(channel)!
  transport.invoke.mockImplementation((name: string, input: unknown) => transport.handlers.get(name)!(event, input))
  const listHandler = transport.handlers.get(listChannel)!
  const deleteHandler = transport.handlers.get(deleteChannel)!
  return { create, list, deleteBookmark, listMarks, update, deleteMark, dispose, event, frame, handler, listHandler, deleteHandler, revoke }
}

describe('注释创建 IPC', () => {
  it('旧书签请求和记录继续有效，严格校验范围批注、快照和 hash', () => {
    expect(validateV1IpcRequest(channel, request)).toBe(true)
    expect(validateV1IpcRequest(channel, { ...request, kind: 'highlight', end: request.start })).toBe(false)
    expect(validateV1IpcRequest(channel, markRequest)).toBe(true)
    expect(validateV1IpcResponse(channel, { ok: true, value: record }, request)).toBe(true)
    for (const extra of [{ contentHash: null }, { contentHash: 'a'.repeat(63) }, { contentHash: 'x'.repeat(64) }, { chapterTitle: '伪造' }]) {
      expect(validateV1IpcRequest(channel, { ...request, ...extra })).toBe(false)
    }
    for (const extra of [{ chapterId: '1' }, { chapterId: 2, chapterTitle: 'a' }, { chapterId: '1', chapterTitle: null },
      { chapterId: null, chapterTitle: 'x'.repeat(1001) }, { chapterId: null, chapterTitle: null, createdAt: '昨日' },
      { bookId: 'other' }, { start: { ...request.start, offset: 3 } }]) {
      expect(validateV1IpcResponse(channel, { ok: true, value: { ...record, ...extra } }, request)).toBe(false)
    }
  })

  it('从 preload 到已注册主进程通道，拒绝未知字段、非受信窗口与无效响应', async () => {
    const f = setup()
    await expect(api.create({ ...request, contentHash: 'b'.repeat(64) })).resolves.toMatchObject({ ok: true, value: { quote: '正文' } })
    expect(f.create).toHaveBeenCalledTimes(1)
    await expect(api.create({ ...request, contentHash: 'bad' })).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
    expect(transport.invoke).toHaveBeenCalledTimes(1)
    await expect(f.handler(f.event, { ...request, path: '/private' })).resolves.toMatchObject({ error: { code: 'INVALID_REQUEST' } })
    await expect(f.handler({ ...f.event, senderFrame: { ...f.frame } }, request)).resolves.toMatchObject({ error: { code: 'PERMISSION_DENIED' } })
    expect(f.create).toHaveBeenCalledTimes(1)
    f.create.mockResolvedValueOnce({ ...record, bookId: 'other' })
    await expect(api.create(request)).resolves.toMatchObject({ error: { code: 'INTERNAL_ERROR' } })
  })

  it('旧书库安全拒绝，释放后旧 handler 无法创建书签', async () => {
    const f = setup(false)
    await expect(api.create(request)).resolves.toMatchObject({ error: { code: 'UNSUPPORTED_FORMAT' } })
    expect(f.create).not.toHaveBeenCalled()
    f.dispose()
    f.dispose()
    expect(transport.handlers.has(channel)).toBe(false)
    await expect(f.handler(f.event, request)).resolves.toMatchObject({ error: { code: 'CANCELLED' } })
  })

  it('异步读正文期间撤销信任阻止写入', async () => {
    const f = setup()
    const commit = vi.fn()
    f.create.mockImplementationOnce(async (_root, _input, guard) => {
      await Promise.resolve()
      f.revoke()
      guard()
      commit()
      return record
    })
    await expect(api.create(request)).resolves.toMatchObject({ error: { code: 'PERMISSION_DENIED' } })
    expect(commit).not.toHaveBeenCalled()
  })

  it('写入完成后撤销信任也不会向失去权限的窗口返回原文', async () => {
    const f = setup()
    f.create.mockImplementationOnce(async () => {
      f.revoke()
      return { ...record, quote: '原文' }
    })
    await expect(api.create(request)).resolves.toEqual({ ok: false, error: { code: 'PERMISSION_DENIED', message: expect.any(String) } })
  })
})

describe('范围批注 IPC', () => {
  it('Preload 和 Main 路由创建、分页、编辑和删除，书签通道独立', async () => {
    const f = setup()
    f.create.mockResolvedValueOnce(mark)
    await expect(api.create(markRequest)).resolves.toEqual({ ok: true, value: mark })
    await expect(api.listMarks(listRequest)).resolves.toEqual({ ok: true, value: { items: [mark], nextCursor: null } })
    await expect(api.update(edit)).resolves.toEqual({ ok: true, value: edited })
    const deletion = { ...version, expectedUpdatedAt: edited.updatedAt }
    await expect(api.deleteMark(deletion)).resolves.toEqual({ ok: true, value: { deleted: true } })
    expect(f.listMarks).toHaveBeenCalledWith(listRequest)
    expect(f.update).toHaveBeenCalledWith(edit)
    expect(f.deleteMark).toHaveBeenCalledWith(deletion)
    expect(f.list).not.toHaveBeenCalled()
    expect(f.deleteBookmark).not.toHaveBeenCalled()
  })

  it.each([
    ['listMarks', listRequest], ['update', edit], ['deleteMark', version],
  ] as const)('%s 拒绝子帧、额外字段、注销后的请求和旧书库', async (name, input) => {
    const f = setup()
    const key = V1_IPC_CHANNELS.annotations[name]
    const invoke = transport.handlers.get(key)!
    await expect(invoke({ ...f.event, senderFrame: { ...f.frame } }, input)).resolves.toMatchObject({ error: { code: 'PERMISSION_DENIED' } })
    await expect(invoke(f.event, { ...input, path: '/private' })).resolves.toMatchObject({ error: { code: 'INVALID_REQUEST' } })
    f.dispose()
    await expect(invoke(f.event, input)).resolves.toMatchObject({ error: { code: 'CANCELLED' } })
    expect(f[name]).not.toHaveBeenCalled()
    const legacy = setup(false)
    await expect(transport.handlers.get(key)!(legacy.event, input)).resolves.toMatchObject({ error: { code: 'UNSUPPORTED_FORMAT' } })
  })

  it('Preload 在发送前阻止无效版本和笔记，并拦截跨书返回值', async () => {
    setup()
    await expect(api.update({ ...edit, note: ' ' })).resolves.toMatchObject({ error: { code: 'INVALID_REQUEST' } })
    await expect(api.deleteMark({ ...version, expectedUpdatedAt: '' })).resolves.toMatchObject({ error: { code: 'INVALID_REQUEST' } })
    expect(transport.invoke).not.toHaveBeenCalled()
    transport.invoke.mockResolvedValueOnce({ ok: true, value: { ...edited, bookId: 'other' } })
    await expect(api.update(edit)).resolves.toMatchObject({ error: { code: 'INTERNAL_ERROR' } })
  })

  it('区分书签和批注冲突，缺失及存储错误不泄露原始异常', async () => {
    const f = setup()
    f.create.mockRejectedValueOnce(new BookmarkConflict()).mockRejectedValueOnce(new BookmarkConflict())
    await expect(api.create(request)).resolves.toMatchObject({ error: { code: 'CONFLICT', message: expect.stringContaining('书签') } })
    await expect(api.create(markRequest)).resolves.toMatchObject({ error: { code: 'CONFLICT', message: expect.stringContaining('批注') } })
    f.update.mockImplementationOnce(() => { throw new BookmarkConflict() })
    await expect(api.update(edit)).resolves.toMatchObject({ error: { code: 'CONFLICT' } })
    f.deleteMark.mockImplementationOnce(() => { throw new AppError('BOOK_NOT_FOUND', edit.note) })
    await expect(api.deleteMark(version)).resolves.toEqual({ ok: false, error: { code: 'NOT_FOUND', message: expect.not.stringContaining(edit.note) } })
    f.listMarks.mockRejectedValueOnce(new AppError('STORAGE_FAILED', edit.note))
    await expect(api.listMarks(listRequest)).resolves.toEqual({ ok: false, error: { code: 'STORAGE_FAILED', message: expect.not.stringContaining(edit.note) } })
  })

  it('Main 拦截错误记录和删除响应，读取期间撤销权限后不返回摘录', async () => {
    const f = setup()
    const invoke = (name: 'listMarks' | 'update' | 'deleteMark', input: unknown) =>
      transport.handlers.get(V1_IPC_CHANNELS.annotations[name])!(f.event, input)
    f.listMarks.mockResolvedValueOnce({ items: [listedRecord], nextCursor: null })
    f.update.mockReturnValueOnce({ ...edited, id: 'other' })
    f.deleteMark.mockReturnValueOnce(1 as never)
    for (const result of [invoke('listMarks', listRequest), invoke('update', edit), invoke('deleteMark', version)]) {
      await expect(result).resolves.toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } })
    }
    const pending = invoke('listMarks', listRequest)
    f.revoke()
    await expect(pending).resolves.toEqual({ ok: false, error: { code: 'PERMISSION_DENIED', message: expect.any(String) } })
  })
})

describe('书签列表 IPC', () => {
  it('通过现有 Preload 白名单访问 Main，拒绝额外请求字段和非受信子 frame', async () => {
    const f = setup()
    await expect(api.list(listRequest)).resolves.toEqual({ ok: true, value: { items: [listedRecord], nextCursor: null } })
    expect(transport.invoke).toHaveBeenCalledWith(listChannel, listRequest)
    await expect(api.list({ ...listRequest, pageSize: 0 })).resolves.toMatchObject({ error: { code: 'INVALID_REQUEST' } })
    expect(transport.invoke).toHaveBeenCalledTimes(1)
    await expect(f.listHandler(f.event, { ...listRequest, kind: 'note' })).resolves.toMatchObject({ error: { code: 'INVALID_REQUEST' } })
    await expect(f.listHandler({ ...f.event, senderFrame: { ...f.frame } }, listRequest))
      .resolves.toMatchObject({ error: { code: 'PERMISSION_DENIED' } })
    expect(f.list).toHaveBeenCalledTimes(1)
  })

  it('Main 拦截跨书、不支持类型、超请求页数和无效游标响应', async () => {
    const f = setup()
    for (const value of [
      { items: [{ ...listedRecord, bookId: 'other' }], nextCursor: null },
      { items: [{ ...listedRecord, kind: 'highlight' as const, end: listedRecord.start }], nextCursor: null },
      { items: [{ ...listedRecord, start: { schemaVersion: 1 as const, format: 'pdf' as const, pageIndex: 0 } }], nextCursor: null },
      { items: [{ ...listedRecord, orphaned: '伪造' as never }], nextCursor: null },
      { items: [listedRecord, { ...listedRecord, id: 'abc-2' }], nextCursor: null },
      { items: [], nextCursor: '游标' },
      { items: [listedRecord], nextCursor: '' },
    ]) {
      f.list.mockResolvedValueOnce(value)
      await expect(f.listHandler(f.event, listRequest)).resolves.toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } })
    }
    f.list.mockResolvedValueOnce({ items: [{ ...listedRecord, orphaned: true }], nextCursor: null })
    await expect(api.list(listRequest)).resolves.toMatchObject({ ok: true, value: { items: [{ orphaned: true }] } })
  })

  it('旧书库、缺失书籍与仓储错误保持稳定错误码，关闭后撤销已注册通道', async () => {
    const legacy = setup(false)
    await expect(api.list(listRequest)).resolves.toMatchObject({ error: { code: 'UNSUPPORTED_FORMAT' } })
    expect(legacy.list).not.toHaveBeenCalled()
    legacy.dispose()
    expect(transport.handlers.has(listChannel)).toBe(false)
    await expect(legacy.listHandler(legacy.event, listRequest)).resolves.toMatchObject({ error: { code: 'CANCELLED' } })

    const sqlite = setup()
    sqlite.list.mockRejectedValueOnce(new AppError('BOOK_NOT_FOUND', '私有路径')).mockRejectedValueOnce(new AppError('STORAGE_FAILED', '私有路径'))
    await expect(api.list(listRequest)).resolves.toEqual({ ok: false, error: { code: 'NOT_FOUND', message: '这本书已不在书架中。' } })
    await expect(api.list(listRequest)).resolves.toEqual({ ok: false, error: { code: 'STORAGE_FAILED', message: '无法读取书签，请稍后重试。' } })
  })

  it.each(['撤销信任', '注销通道'] as const)('%s 后不会把读取到的摘要返回给调用者', async (reason) => {
    const f = setup()
    f.list.mockImplementationOnce(async () => {
      await Promise.resolve()
      if (reason === '撤销信任') f.revoke()
      else f.dispose()
      return { items: [listedRecord], nextCursor: null }
    })
    await expect(api.list(listRequest)).resolves.toEqual({ ok: false, error: {
      code: reason === '撤销信任' ? 'PERMISSION_DENIED' : 'CANCELLED', message: expect.any(String),
    } })
  })
})

describe('删除书签 IPC', () => {
  const deletion: BookmarkDeleteRequest = { bookId: record.bookId, annotationId: record.id }

  it('通过专用通道返回两个布尔结果，由 Preload 和 Main 拒绝不合规范的请求', async () => {
    const f = setup()
    f.deleteBookmark.mockReturnValueOnce(true).mockReturnValueOnce(false)
    await expect(api.deleteBookmark(deletion)).resolves.toEqual({ ok: true, value: { deleted: true } })
    await expect(api.deleteBookmark(deletion)).resolves.toEqual({ ok: true, value: { deleted: false } })
    expect(transport.invoke).toHaveBeenCalledWith(deleteChannel, deletion)
    for (const invalid of [
      { bookId: deletion.bookId }, { ...deletion, bookId: ' ' }, { ...deletion, annotationId: 1 },
      { ...deletion, annotationId: 'x'.repeat(257) }, { ...deletion, annotationId: 'id\0' },
      { ...deletion, kind: 'note' },
    ]) {
      await expect(api.deleteBookmark(invalid as BookmarkDeleteRequest)).resolves.toMatchObject({ error: { code: 'INVALID_REQUEST' } })
      await expect(f.deleteHandler(f.event, invalid)).resolves.toMatchObject({ error: { code: 'INVALID_REQUEST' } })
    }
    await expect(f.deleteHandler({ ...f.event, senderFrame: { ...f.frame } }, deletion))
      .resolves.toMatchObject({ error: { code: 'PERMISSION_DENIED' } })
    expect(transport.invoke).toHaveBeenCalledTimes(2)
    expect(f.deleteBookmark).toHaveBeenCalledTimes(2)
  })

  it('存储错误使用固定文案，Preload 拒绝错误类型和额外响应字段', async () => {
    const f = setup()
    f.deleteBookmark.mockImplementationOnce(() => { throw new AppError('STORAGE_FAILED', '私有路径') })
    await expect(api.deleteBookmark(deletion)).resolves.toEqual({
      ok: false, error: { code: 'STORAGE_FAILED', message: '无法删除书签，请稍后重试。' },
    })
    for (const value of [{ deleted: 1 }, { deleted: true, quote: '正文' }]) {
      transport.invoke.mockResolvedValueOnce({ ok: true, value })
      await expect(api.deleteBookmark(deletion)).resolves.toMatchObject({ error: { code: 'INTERNAL_ERROR' } })
    }
  })

  it('旧书库报告不支持，注销后旧 handler 无法再执行删除', async () => {
    const f = setup(false)
    await expect(api.deleteBookmark(deletion)).resolves.toMatchObject({ error: { code: 'UNSUPPORTED_FORMAT' } })
    f.dispose()
    expect(transport.handlers.has(deleteChannel)).toBe(false)
    await expect(f.deleteHandler(f.event, deletion)).resolves.toMatchObject({ error: { code: 'CANCELLED' } })
    expect(f.deleteBookmark).not.toHaveBeenCalled()
  })
})
