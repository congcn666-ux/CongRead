// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { IPC_CHANNELS, type CongReadApi } from '../../src/shared/ipc-contract'
import {
  V1_IPC_CHANNELS,
  type AnnotationCreateRequest,
  type AnnotationExportRequest,
  type AnnotationUpdateRequest,
} from '../../src/shared/ipc'
import { createTaskSnapshot, transitionTask } from '../../src/main/services/tasks/state-machine'

const electronMock = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn(),
  invoke: vi.fn(),
  send: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn(),
}))

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: electronMock.exposeInMainWorld },
  ipcRenderer: {
    invoke: electronMock.invoke,
    send: electronMock.send,
    on: electronMock.on,
    removeListener: electronMock.removeListener,
  },
}))

await import('../../src/preload/index')

function exposedApi(): CongReadApi {
  const call = electronMock.exposeInMainWorld.mock.calls[0]
  if (!call || call[0] !== 'congRead') throw new Error('Preload API was not exposed')
  return call[1] as CongReadApi
}

describe('Preload 白名单契约', () => {
  beforeEach(() => {
    electronMock.invoke.mockReset()
    electronMock.send.mockReset()
    electronMock.on.mockReset()
    electronMock.removeListener.mockReset()
  })

  it('只暴露冻结的领域方法与 MVP 兼容方法', () => {
    const api = exposedApi()
    expect(Object.isFrozen(api)).toBe(true)
    expect(Object.keys(api).sort()).toEqual([
      'annotations', 'backup', 'batchReport', 'cancelBatch', 'cancelEncoding', 'chapters', 'chooseAndImportBook', 'confirmClose', 'deleteBook',
      'exitFullscreen', 'getBookPreferences', 'getSettings', 'library', 'listBooks', 'onBatchProgress', 'onBeforeClose', 'onFileDrop', 'onFullscreenChanged', 'onPowerStateChanged', 'previewEncoding', 'readBook', 'reader',
      'tasks', 'search', 'stats', 'switchEncoding', 'toggleFullscreen', 'updateBookPreferences', 'updateProgress', 'updateSettings', 'updates',
    ].sort())
    expect(Object.keys(api.library).sort()).toEqual(['cover', 'deleteTag', 'emptyTrash', 'emptyTrashStatus', 'importFiles', 'list', 'metadata', 'organize', 'purgeBook', 'restoreBook', 'saveTag', 'shelfPage', 'tagPage', 'trashPage'])
    expect(Object.keys(api.reader).sort()).toEqual(['open', 'updateProgress'])
    expect(Object.keys(api.stats).sort()).toEqual(['activity', 'clear', 'summary'])
    expect(Object.keys(api.annotations).sort()).toEqual(['create', 'deleteBookmark', 'deleteMark', 'exportBook', 'list', 'listMarks', 'update'])
    expect(Object.keys(api.backup).sort()).toEqual(['create', 'restore'])
    expect(Object.keys(api.updates)).toEqual(['check', 'prompt', 'decide', 'settings', 'subscribe'])
    expect(Object.keys(api.tasks).sort()).toEqual(['cancel', 'subscribe'])
    expect(Object.keys(api.search).sort()).toEqual(['cancel', 'query', 'queryCancellable', 'status'])
    expect(Object.keys(api.chapters).sort()).toEqual(['hiddenPage', 'hiddenStatus', 'hide', 'locate', 'page', 'restore', 'status'])
    expect([
      api.library, api.reader, api.annotations, api.backup, api.updates, api.tasks, api.search, api.chapters, api.stats,
    ].every(Object.isFrozen)).toBe(true)
  })

  it('没有任意文件、Node 或通用 IPC 入口', () => {
    const api = exposedApi() as unknown as Record<string, unknown>
    for (const forbidden of ['fs', 'readFile', 'writeFile', 'openPath', 'require', 'invoke', 'send']) {
      expect(api).not.toHaveProperty(forbidden)
    }
  })

  it('书籍元数据使用固定通道并校验操作和返回快照', async () => {
    const api = exposedApi().library
    const bookId = 'book-1'
    const imported = { title: '导入书名', author: null, description: null }
    const current = { title: '编辑书名', author: null, description: '首行\n次行' }
    const read = { bookId, action: 'read' } as const
    const save = { bookId, action: 'save', metadata: { title: ' 编辑书名 ', author: '', description: ' 首行\r\n次行 ' } } as const
    const restore = { bookId, action: 'restore' } as const
    const result = { ok: true, value: { current, imported } }
    const restored = { ok: true, value: { current: imported, imported } }
    electronMock.invoke.mockResolvedValueOnce(result).mockResolvedValueOnce(result).mockResolvedValueOnce(restored)
    await expect(api.metadata(read)).resolves.toEqual(result)
    await expect(api.metadata(save)).resolves.toEqual(result)
    await expect(api.metadata(restore)).resolves.toEqual(restored)
    const channel = V1_IPC_CHANNELS.library.metadata
    expect(electronMock.invoke.mock.calls).toEqual([[channel, read], [channel, save], [channel, restore]])

    electronMock.invoke.mockClear()
    const withPath = { ...read, sourcePath: '/private/书.txt' }
    await expect(api.metadata(withPath)).resolves.toMatchObject({ error: { code: 'INVALID_REQUEST' } })
    expect(electronMock.invoke).not.toHaveBeenCalled()

    electronMock.invoke.mockResolvedValueOnce(result)
    await expect(api.metadata(restore)).resolves.toMatchObject({ error: { code: 'INTERNAL_ERROR' } })
  })

  it('封面操作通过固定通道，过滤渲染进程附带的路径和主进程的非图片响应', async () => {
    const api = exposedApi().library
    const choose = { bookId: 'book-1', action: 'choose' } as const
    const save = { bookId: choose.bookId, action: 'save', mode: 'selected',
      metadata: { title: '书名', author: null, description: null } } as const
    const withPath = { ...choose, path: 'C:\\private\\cover.png' }
    await expect(api.cover(withPath)).resolves.toMatchObject({ error: { code: 'INVALID_REQUEST' } })
    expect(electronMock.invoke).not.toHaveBeenCalled()

    const thumbnail = { ok: true, value: 'data:image/png;base64,iVBORw0KGgo=' }
    const saved = { ok: true, value: null }
    electronMock.invoke.mockResolvedValueOnce(thumbnail).mockResolvedValueOnce(saved)
      .mockResolvedValueOnce({ ok: true, value: 'file:///private/cover.png' })
    await expect(api.cover(choose)).resolves.toEqual(thumbnail)
    await expect(api.cover(save)).resolves.toEqual(saved)
    await expect(api.cover(choose)).resolves.toMatchObject({ error: { code: 'INTERNAL_ERROR' } })
    const channel = V1_IPC_CHANNELS.library.cover
    expect(electronMock.invoke.mock.calls).toEqual([[channel, choose], [channel, save], [channel, choose]])
  })

  it('阅读活动传到固定通道并拒绝额外请求字段和无效响应', async () => {
    const { stats } = exposedApi()
    const request = { bookId: 'book-1', signal: 'position' as const, offset: 42 }
    const extra = { ...request, startedAt: 42 }
    await expect(stats.activity(extra)).resolves.toMatchObject({ error: { code: 'INVALID_REQUEST' } })
    expect(electronMock.invoke).not.toHaveBeenCalled()

    electronMock.invoke.mockResolvedValueOnce({ ok: true, value: true })
      .mockResolvedValueOnce({ ok: true, value: { accepted: true } })
    await expect(stats.activity(request)).resolves.toEqual({ ok: true, value: true })
    await expect(stats.activity(request)).resolves.toMatchObject({ error: { code: 'INTERNAL_ERROR' } })
    expect(electronMock.invoke.mock.calls).toEqual([
      [V1_IPC_CHANNELS.stats.activity, request], [V1_IPC_CHANNELS.stats.activity, request],
    ])
  })

  it('阅读统计通过固定通道查询并检查返回范围', async () => {
    const { stats } = exposedApi()
    const request = { range: 'all' } as const
    const injected = { ...request, bookId: 'book-1' }
    await expect(stats.summary(injected)).resolves.toMatchObject({ error: { code: 'INVALID_REQUEST' } })
    expect(electronMock.invoke).not.toHaveBeenCalled()

    const empty = { ok: true, value: { seconds: 0, characters: 0, streak: 0, days: [], books: [] } }
    electronMock.invoke.mockResolvedValue(empty)
    await expect(stats.summary(request)).resolves.toEqual(empty)
    await expect(stats.summary({ range: 7 })).resolves.toMatchObject({ error: { code: 'INTERNAL_ERROR' } })
    expect(electronMock.invoke.mock.calls).toEqual([
      [V1_IPC_CHANNELS.stats.summary, request], [V1_IPC_CHANNELS.stats.summary, { range: 7 }],
    ])
  })

  it('清除阅读统计只在明确确认后调用固定通道', async () => {
    const { stats } = exposedApi()
    const confirmation = { confirmed: true } as const
    const unconfirmed = { confirmed: false } as unknown as typeof confirmation
    await expect(stats.clear(unconfirmed)).resolves.toMatchObject({ error: { code: 'INVALID_REQUEST' } })
    const extra = { ...confirmation, range: 'all' }
    await expect(stats.clear(extra)).resolves.toMatchObject({ error: { code: 'INVALID_REQUEST' } })
    expect(electronMock.invoke).not.toHaveBeenCalled()

    const result = { ok: true, value: true }
    electronMock.invoke.mockResolvedValueOnce(result).mockResolvedValueOnce({ ok: true, value: 'true' })
    await expect(stats.clear(confirmation)).resolves.toEqual(result)
    await expect(stats.clear(confirmation)).resolves.toMatchObject({ error: { code: 'INTERNAL_ERROR' } })
    expect(electronMock.invoke.mock.calls).toEqual([
      [V1_IPC_CHANNELS.stats.clear, confirmation], [V1_IPC_CHANNELS.stats.clear, confirmation],
    ])
  })

  it('书架与标签管理只使用固定通道并校验双向数据', async () => {
    const api = exposedApi().library
    const channels = V1_IPC_CHANNELS.library
    const paging = { cursor: null, pageSize: 20 }
    const tag = { id: 'tag-1', name: '历史' }
    const organization = { bookId: 'book-1', status: 'finished' as const, tagIds: ['tag-1'] }
    const saving = { id: null, name: ' 历史 ' }
    const deletion = { id: tag.id }
    const ok = (value: unknown) => ({ ok: true, value })
    const shelfPage = ok({ items: [], nextCursor: null })
    const tagPage = ok({ items: [tag], nextCursor: null })
    electronMock.invoke.mockResolvedValueOnce(shelfPage).mockResolvedValueOnce(tagPage)
      .mockResolvedValueOnce(ok(organization)).mockResolvedValueOnce(ok(tag)).mockResolvedValueOnce(ok({ deleted: true }))
    await expect(api.shelfPage(paging)).resolves.toEqual(shelfPage)
    await expect(api.tagPage(paging)).resolves.toEqual(tagPage)
    await expect(api.organize(organization)).resolves.toEqual(ok(organization))
    await expect(api.saveTag(saving)).resolves.toEqual(ok(tag))
    await expect(api.deleteTag(deletion)).resolves.toEqual(ok({ deleted: true }))
    expect(electronMock.invoke.mock.calls).toEqual([
      [channels.shelfPage, paging], [channels.tagPage, paging], [channels.organize, organization],
      [channels.saveTag, saving], [channels.deleteTag, deletion],
    ])

    electronMock.invoke.mockClear()
    await expect(api.shelfPage({ ...paging, pageSize: 0 })).resolves.toMatchObject({ error: { code: 'INVALID_REQUEST' } })
    await expect(api.organize({ ...organization, tagIds: [''] })).resolves.toMatchObject({ error: { code: 'INVALID_REQUEST' } })
    await expect(api.saveTag({ ...saving, name: '字'.repeat(101) })).resolves.toMatchObject({ error: { code: 'INVALID_REQUEST' } })
    expect(electronMock.invoke).not.toHaveBeenCalled()

    electronMock.invoke.mockResolvedValueOnce(ok({ ...organization, bookId: 'other' }))
    await expect(api.organize(organization)).resolves.toMatchObject({ error: { code: 'INTERNAL_ERROR' } })
  })

  it('回收站分页只调用固定通道，并拒绝无效游标和多余的响应字段', async () => {
    const request = { cursor: null, pageSize: 1 }
    const book = { id: '11111111-1111-4111-8111-111111111111', title: '历史', author: null, deletedAt: '2026-12-17T00:00:00.000Z' }
    const response = { ok: true, value: { items: [book], nextCursor: `${book.deletedAt}|${book.id}` } }
    const { trashPage } = exposedApi().library

    await expect(trashPage({ ...request, cursor: book.id })).resolves.toMatchObject({ error: { code: 'INVALID_REQUEST' } })
    expect(electronMock.invoke).not.toHaveBeenCalled()

    electronMock.invoke.mockResolvedValueOnce(response).mockResolvedValueOnce({ ...response, value: {
      ...response.value, items: [{ ...book, originalPath: '/private' }],
    } })
    await expect(trashPage(request)).resolves.toEqual(response)
    await expect(trashPage(request)).resolves.toMatchObject({ error: { code: 'INTERNAL_ERROR' } })
    expect(electronMock.invoke.mock.calls).toEqual([
      [V1_IPC_CHANNELS.library.trashPage, request], [V1_IPC_CHANNELS.library.trashPage, request],
    ])
  })

  it('恢复书籍使用固定通道，并校验成功响应对应原请求', async () => {
    const request = { bookId: '11111111-1111-4111-8111-111111111111', deletedAt: '2026-12-17T00:00:00.000Z' }
    const response = { ok: true, value: request }
    const { restoreBook } = exposedApi().library

    await expect(restoreBook({ ...request, deletedAt: '' })).resolves.toMatchObject({ error: { code: 'INVALID_REQUEST' } })
    expect(electronMock.invoke).not.toHaveBeenCalled()

    electronMock.invoke.mockResolvedValueOnce(response).mockResolvedValueOnce({ ...response, value: {
      ...request, deletedAt: '2026-12-18T00:00:00.000Z',
    } })
    await expect(restoreBook(request)).resolves.toEqual(response)
    await expect(restoreBook(request)).resolves.toMatchObject({ error: { code: 'INTERNAL_ERROR' } })
    expect(electronMock.invoke.mock.calls).toEqual([
      [V1_IPC_CHANNELS.library.restoreBook, request], [V1_IPC_CHANNELS.library.restoreBook, request],
    ])
  })

  it('彻底删除书籍只在明确确认后调用固定通道，并校验成功响应对应原请求', async () => {
    const target = { bookId: '11111111-1111-4111-8111-111111111111', deletedAt: '2026-12-17T00:00:00.000Z' }
    const request = { ...target, confirmed: true as const }
    const response = { ok: true, value: target }
    const { purgeBook } = exposedApi().library

    await expect(purgeBook({ ...target, confirmed: false } as unknown as typeof request))
      .resolves.toMatchObject({ error: { code: 'INVALID_REQUEST' } })
    await expect(purgeBook({ ...request, extra: true } as unknown as typeof request))
      .resolves.toMatchObject({ error: { code: 'INVALID_REQUEST' } })
    expect(electronMock.invoke).not.toHaveBeenCalled()

    electronMock.invoke.mockResolvedValueOnce(response).mockResolvedValueOnce({
      ok: true, value: { ...target, deletedAt: '2026-12-18T00:00:00.000Z' },
    })
    await expect(purgeBook(request)).resolves.toEqual(response)
    await expect(purgeBook(request)).resolves.toMatchObject({ error: { code: 'INTERNAL_ERROR' } })
    expect(electronMock.invoke.mock.calls).toEqual([
      [V1_IPC_CHANNELS.library.purgeBook, request], [V1_IPC_CHANNELS.library.purgeBook, request],
    ])
  })

  it('清空回收站和状态查询使用固定通道并校验确认标志与任务快照', async () => {
    const { emptyTrash, emptyTrashStatus } = exposedApi().library
    const confirm = { confirmed: true as const }
    const status = {
      taskId: 'empty-trash:1',
      state: 'running' as const,
      total: 2,
      processed: 1,
      succeeded: 1,
      failed: 0,
      cancelled: 0,
      failures: [],
    }
    await expect(emptyTrash({ confirmed: false } as unknown as typeof confirm))
      .resolves.toMatchObject({ error: { code: 'INVALID_REQUEST' } })
    await expect(emptyTrash({ ...confirm, extra: 1 } as unknown as typeof confirm))
      .resolves.toMatchObject({ error: { code: 'INVALID_REQUEST' } })
    await expect(emptyTrashStatus({ taskId: '../bad' }))
      .resolves.toMatchObject({ error: { code: 'INVALID_REQUEST' } })
    expect(electronMock.invoke).not.toHaveBeenCalled()

    electronMock.invoke
      .mockResolvedValueOnce({ ok: true, value: status })
      .mockResolvedValueOnce({ ok: true, value: status })
      .mockResolvedValueOnce({ ok: true, value: { ...status, taskId: 'empty-trash:other' } })
    await expect(emptyTrash(confirm)).resolves.toEqual({ ok: true, value: status })
    await expect(emptyTrashStatus({ taskId: status.taskId })).resolves.toEqual({ ok: true, value: status })
    await expect(emptyTrashStatus({ taskId: status.taskId })).resolves.toMatchObject({ error: { code: 'INTERNAL_ERROR' } })
    expect(electronMock.invoke.mock.calls).toEqual([
      [V1_IPC_CHANNELS.library.emptyTrash, confirm],
      [V1_IPC_CHANNELS.library.emptyTrashStatus, { taskId: status.taskId }],
      [V1_IPC_CHANNELS.library.emptyTrashStatus, { taskId: status.taskId }],
    ])
  })

  it('切换和退出全屏只发送固定通道，不转发窗口参数', () => {
    Reflect.apply(exposedApi().toggleFullscreen, undefined, [42])
    Reflect.apply(exposedApi().exitFullscreen, undefined, [42])
    expect(electronMock.send.mock.calls).toEqual([[IPC_CHANNELS.toggleFullscreen], [IPC_CHANNELS.exitFullscreen]])
  })

  it('先监听再请求当前全屏状态，仅回传布尔值并按原监听器退订', () => {
    const callback = vi.fn()
    const unsubscribe = exposedApi().onFullscreenChanged(callback)
    const [channel, listener] = electronMock.on.mock.calls[0]!
    expect(channel).toBe(IPC_CHANNELS.fullscreenChanged)
    expect(electronMock.on.mock.invocationCallOrder[0]).toBeLessThan(electronMock.send.mock.invocationCallOrder[0]!)
    expect(electronMock.send.mock.calls).toEqual([[IPC_CHANNELS.requestFullscreenState]])
    listener({}, 'true')
    listener({}, true)
    listener({}, false)
    expect(callback.mock.calls).toEqual([[true], [false]])
    unsubscribe()
    expect(electronMock.removeListener).toHaveBeenCalledWith(channel, listener)
  })

  it('onPowerStateChanged 仅转发 suspend/resume 枚举并按原监听器退订', () => {
    const callback = vi.fn()
    const unsubscribe = exposedApi().onPowerStateChanged(callback)
    const [channel, listener] = electronMock.on.mock.calls[0]!
    expect(channel).toBe(IPC_CHANNELS.powerStateChanged)
    listener({}, 'sleep')
    listener({}, null)
    listener({}, 'suspend')
    listener({}, 'resume')
    expect(callback.mock.calls).toEqual([['suspend'], ['resume']])
    unsubscribe()
    expect(electronMock.removeListener).toHaveBeenCalledWith(channel, listener)
  })

  it('V1 方法只调用固定 channel，并在进入 Main 前拒绝非法请求', async () => {
    electronMock.invoke.mockResolvedValueOnce({
      ok: true,
      value: { items: [], nextCursor: null },
    })
    const api = exposedApi()
    await expect(api.library.list({
      cursor: null,
      pageSize: 20,
      includeDeleted: false,
    })).resolves.toEqual({ ok: true, value: { items: [], nextCursor: null } })
    expect(electronMock.invoke).toHaveBeenCalledWith(V1_IPC_CHANNELS.library.list, {
      cursor: null,
      pageSize: 20,
      includeDeleted: false,
    })

    electronMock.invoke.mockClear()
    await expect(api.library.list({
      cursor: null,
      pageSize: 101,
      includeDeleted: false,
    })).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
    expect(electronMock.invoke).not.toHaveBeenCalled()
    const poisoned = Object.defineProperty({}, 'taskId', { get() { throw new Error('secret') } })
    await expect(exposedApi().tasks.cancel(poisoned as never)).resolves.toMatchObject({
      ok: false, error: { code: 'INVALID_REQUEST' },
    })
  })

  it('旧 MVP 方法继续使用原有白名单 channel', async () => {
    electronMock.invoke.mockResolvedValueOnce({ ok: true, value: [] })
    await exposedApi().listBooks()
    expect(electronMock.invoke).toHaveBeenCalledWith(IPC_CHANNELS.listBooks)
  })

  it('单书阅读偏好读写只调用固定白名单 channel', async () => {
    const api = exposedApi()
    const bookId = 'book-pref-1'
    const override = { fontSize: 24, readingMode: 'paged' as const }
    electronMock.invoke
      .mockResolvedValueOnce({ ok: true, value: null })
      .mockResolvedValueOnce({ ok: true, value: override })
      .mockResolvedValueOnce({ ok: true, value: null })
    await expect(api.getBookPreferences(bookId)).resolves.toEqual({ ok: true, value: null })
    await expect(api.updateBookPreferences(bookId, override)).resolves.toEqual({ ok: true, value: override })
    await expect(api.updateBookPreferences(bookId, null)).resolves.toEqual({ ok: true, value: null })
    expect(electronMock.invoke.mock.calls).toEqual([
      [IPC_CHANNELS.getBookPreferences, bookId],
      [IPC_CHANNELS.updateBookPreferences, bookId, override],
      [IPC_CHANNELS.updateBookPreferences, bookId, null],
    ])
  })

  it('保持无参数文件导入并在固定通道传递文件夹选择和批次取消', async () => {
    const api = exposedApi()
    const cancelledSelection = { ok: true, value: null }
    const cancelledBatch = { ok: true, value: true }
    electronMock.invoke.mockResolvedValueOnce(cancelledSelection).mockResolvedValueOnce(cancelledSelection)
      .mockResolvedValueOnce(cancelledBatch)
    await expect(api.chooseAndImportBook()).resolves.toEqual(cancelledSelection)
    await expect(api.chooseAndImportBook('folder')).resolves.toEqual(cancelledSelection)
    await expect(api.cancelBatch('batch-1')).resolves.toEqual(cancelledBatch)
    await expect(api.chooseAndImportBook('C:\\private' as 'folder')).resolves.toMatchObject({ error: { code: 'INVALID_REQUEST' } })
    await expect(api.cancelBatch('../batch-1')).resolves.toMatchObject({ error: { code: 'INVALID_REQUEST' } })
    expect(electronMock.invoke.mock.calls).toEqual([
      [IPC_CHANNELS.chooseAndImportBook], [IPC_CHANNELS.chooseAndImportBook, 'folder'], [IPC_CHANNELS.cancelBatch, 'batch-1'],
    ])
  })

  it('批量导入进度只传递安全数据并按原监听器退订', () => {
    const callback = vi.fn()
    const unsubscribe = exposedApi().onBatchProgress(callback)
    const [channel, listener] = electronMock.on.mock.calls[0]!
    expect(channel).toBe(IPC_CHANNELS.batchProgress)
    const event = { sender: 'private' }
    const scan = { id: 'batch-1', total: null }
    const item = { index: 0, name: '小说.txt', code: null }
    const progress = { id: scan.id, total: 2, item }
    listener(event, null)
    listener(event, { ...progress, id: '../bad' })
    listener(event, { ...progress, item: { ...item, name: 'C:\\private\\小说.txt' } })
    listener(event, { ...progress, item: { ...item, index: 2 } })
    listener(event, { ...scan, item })
    expect(callback).not.toHaveBeenCalled()
    listener(event, scan)
    listener(event, { ...progress, path: '/private', item: { ...item, path: '/private/小说.txt' } })
    const failure = { ...progress, item: { index: 1, name: '另一部.txt', code: 'DUPLICATE_BOOK' } }
    listener(event, failure)
    expect(callback.mock.calls).toEqual([[scan], [progress], [failure]])
    unsubscribe()
    expect(electronMock.removeListener).toHaveBeenCalledWith(IPC_CHANNELS.batchProgress, listener)
  })

  it('导出批注仅调用固定通道并拒绝请求或响应中的路径', async () => {
    const api = exposedApi().annotations
    const request: AnnotationExportRequest = { bookId: 'af59a7fb-ff39-4ec1-aa2e-6b38a764dc90', format: 'md' }
    const withPath = { ...request, path: '/private/library/export.md' }
    expect(await api.exportBook(withPath)).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
    expect(electronMock.invoke).not.toHaveBeenCalled()

    const saved = { ok: true, value: { state: 'saved' } }
    electronMock.invoke.mockResolvedValueOnce(saved)
    expect(await api.exportBook(request)).toEqual(saved)
    expect(electronMock.invoke).toHaveBeenLastCalledWith('annotations:v1:export-book', request)

    electronMock.invoke.mockResolvedValueOnce({ ok: true, value: { state: 'saved', path: withPath.path } })
    expect(await api.exportBook(request)).toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } })
  })

  it('范围批注仅走固定通道，过滤无效请求和不匹配的主进程响应', async () => {
    const api = exposedApi().annotations
    const channels = V1_IPC_CHANNELS.annotations
    const selection = { bookId: 'book-1', kind: 'highlight' as const,
      start: { schemaVersion: 1 as const, format: 'txt' as const, offset: 2 },
      end: { schemaVersion: 1 as const, format: 'txt' as const, offset: 4 }, quote: '正文', note: null }
    const creation: AnnotationCreateRequest = { ...selection, contentHash: 'a'.repeat(64) }
    const list = { bookId: selection.bookId, cursor: null, pageSize: 1 }
    const timestamp = '2026-09-03T00:00:00.000Z'
    const mark = { ...selection, id: 'mark-1', createdAt: timestamp, updatedAt: timestamp }
    const deletion = { bookId: selection.bookId, annotationId: mark.id, expectedUpdatedAt: timestamp }
    const edit: AnnotationUpdateRequest = { ...deletion, kind: 'note', note: '有一条笔记' }
    const updated = { ...mark, kind: edit.kind, note: edit.note, updatedAt: '2026-09-03T00:00:00.001Z' }
    const ok = (value: unknown) => ({ ok: true, value })
    electronMock.invoke.mockResolvedValueOnce(ok(mark))
      .mockResolvedValueOnce(ok({ items: [mark], nextCursor: null }))
      .mockResolvedValueOnce(ok(updated))
      .mockResolvedValueOnce(ok({ deleted: true }))
    await expect(api.create(creation)).resolves.toEqual(ok(mark))
    await expect(api.listMarks(list)).resolves.toEqual(ok({ items: [mark], nextCursor: null }))
    await expect(api.update(edit)).resolves.toEqual(ok(updated))
    await expect(api.deleteMark(deletion)).resolves.toEqual(ok({ deleted: true }))
    expect(electronMock.invoke.mock.calls).toEqual([
      [channels.create, creation], [channels.listMarks, list], [channels.update, edit], [channels.deleteMark, deletion],
    ])

    electronMock.invoke.mockClear()
    await expect(api.create({ ...creation, end: creation.start })).resolves.toMatchObject({ error: { code: 'INVALID_REQUEST' } })
    await expect(api.update({ ...edit, note: '   ' })).resolves.toMatchObject({ error: { code: 'INVALID_REQUEST' } })
    await expect(api.deleteMark({ ...deletion, expectedUpdatedAt: '昨日' })).resolves.toMatchObject({ error: { code: 'INVALID_REQUEST' } })
    expect(electronMock.invoke).not.toHaveBeenCalled()

    electronMock.invoke.mockResolvedValueOnce(ok({ items: [{ ...mark, bookId: 'unrelated' }], nextCursor: null }))
      .mockResolvedValueOnce(ok({ ...updated, id: 'unrelated' }))
      .mockResolvedValueOnce(ok({ deleted: true, bookId: 'unrelated' }))
    await expect(api.listMarks(list)).resolves.toMatchObject({ error: { code: 'INTERNAL_ERROR' } })
    await expect(api.update(edit)).resolves.toMatchObject({ error: { code: 'INTERNAL_ERROR' } })
    await expect(api.deleteMark(deletion)).resolves.toMatchObject({ error: { code: 'INTERNAL_ERROR' } })
  })

  it('编码预览通过固定通道传递书籍 ID、候选编码和可选长度', async () => {
    const api = exposedApi()
    const bookId = 'bb086832-ae4e-4a37-a454-ff9882fb057d'
    const error = { ok: false, error: { code: 'BOOK_NOT_FOUND', message: '未找到书籍。' } }
    electronMock.invoke.mockResolvedValue(error)
    await expect(api.previewEncoding(bookId, 'utf-8')).resolves.toEqual(error)
    await expect(api.previewEncoding(bookId, 'gb18030', 100)).resolves.toEqual(error)
    expect(electronMock.invoke.mock.calls).toEqual([
      [IPC_CHANNELS.previewEncoding, bookId, 'utf-8', undefined],
      [IPC_CHANNELS.previewEncoding, bookId, 'gb18030', 100],
    ])
  })

  it('tasks 取消只调用固定 channel 并严格校验请求响应', async () => {
    electronMock.invoke.mockResolvedValueOnce({ ok: true, value: { accepted: true } })
    await expect(exposedApi().tasks.cancel({ taskId: 'task-1' })).resolves.toEqual({
      ok: true, value: { accepted: true },
    })
    expect(electronMock.invoke).toHaveBeenCalledWith(V1_IPC_CHANNELS.tasks.cancel, { taskId: 'task-1' })
    electronMock.invoke.mockClear()
    await expect(exposedApi().tasks.cancel({ taskId: '../bad' })).resolves.toMatchObject({
      ok: false, error: { code: 'INVALID_REQUEST' },
    })
    expect(electronMock.invoke).not.toHaveBeenCalled()
  })

  it('tasks 订阅在通知 Main 前绑定固定 listener，多回调共享并幂等精确退订', () => {
    const first = vi.fn(() => { throw new Error('renderer listener') }), second = vi.fn()
    const unsubscribeFirst = exposedApi().tasks.subscribe(first)
    const unsubscribeSecond = exposedApi().tasks.subscribe(second)
    expect(electronMock.on).toHaveBeenCalledTimes(1)
    expect(electronMock.send).toHaveBeenCalledTimes(1)
    expect(electronMock.on.mock.invocationCallOrder[0]).toBeLessThan(electronMock.send.mock.invocationCallOrder[0]!)
    const [channel, listener] = electronMock.on.mock.calls[0]!
    const [, request] = electronMock.send.mock.calls[0]!
    expect(channel).toBe(V1_IPC_CHANNELS.tasks.snapshots)
    expect(request).toEqual({ subscriptionId: 'preload-tasks-1' })
    const task = createTaskSnapshot({ id: 'task-1', type: 'import', createdAt: '2026-09-03T00:00:00.000Z' })
    listener({}, { schemaVersion: 1, subscriptionId: 'wrong-id', snapshots: [task] })
    listener({}, { schemaVersion: 1, subscriptionId: 'preload-tasks-1', snapshots: [{ ...task, extra: true }] })
    expect(second).not.toHaveBeenCalled()
    listener({}, { schemaVersion: 1, subscriptionId: 'preload-tasks-1', snapshots: [task] })
    expect(first).toHaveBeenCalledTimes(1); expect(second).toHaveBeenCalledTimes(1)
    const running = transitionTask(task, { type: 'start', at: '2026-09-03T00:00:01.000Z' })
    const terminal = transitionTask(running, { type: 'succeed', at: '2026-09-03T00:00:02.000Z' })
    listener({}, { schemaVersion: 1, subscriptionId: 'preload-tasks-1', snapshots: [terminal] })
    expect(first).toHaveBeenCalledTimes(2); expect(second).toHaveBeenCalledTimes(2)
    const snapshots = second.mock.calls[1]![0]
    expect(snapshots[0]).toMatchObject({ id: 'task-1', state: 'succeeded', phase: 'finished' })
    expect(Object.isFrozen(snapshots)).toBe(true); expect(Object.isFrozen(snapshots[0])).toBe(true)
    const late = vi.fn(() => { throw new Error('late renderer listener') })
    const unsubscribeLate = exposedApi().tasks.subscribe(late)
    expect(late).toHaveBeenCalledTimes(1)
    expect(late).toHaveBeenCalledWith(snapshots)
    expect(electronMock.on).toHaveBeenCalledTimes(1)
    unsubscribeFirst(); unsubscribeFirst()
    expect(electronMock.removeListener).not.toHaveBeenCalled()
    unsubscribeSecond(); unsubscribeSecond(); unsubscribeLate()
    expect(electronMock.removeListener).toHaveBeenCalledWith(V1_IPC_CHANNELS.tasks.snapshots, listener)
    expect(electronMock.send).toHaveBeenLastCalledWith(V1_IPC_CHANNELS.tasks.unsubscribe, request)

    const afterReset = vi.fn()
    const unsubscribeAfterReset = exposedApi().tasks.subscribe(afterReset)
    expect(afterReset).not.toHaveBeenCalled()
    expect(electronMock.on).toHaveBeenCalledTimes(2)
    expect(electronMock.send).toHaveBeenLastCalledWith(V1_IPC_CHANNELS.tasks.subscribe, {
      subscriptionId: 'preload-tasks-2',
    })
    unsubscribeAfterReset()
  })
})
