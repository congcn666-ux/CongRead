// @vitest-environment node
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { registerIpcHandlers } from '../../src/main/ipc/register-ipc'
import { trustIpcWebContents } from '../../src/main/ipc/trusted-sender'
import type { RepositoryContext } from '../../src/main/services/repository-contracts'
import type { CongReadApi } from '../../src/shared/ipc-contract'
import { V1_IPC_CHANNELS, type AnnotationCreateRequest, type AnnotationRecord } from '../../src/shared/ipc'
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
const request: AnnotationCreateRequest = { kind: 'bookmark', bookId: 'abc', start: { schemaVersion: 1, format: 'txt', offset: 2 },
  end: null, note: null, quote: null }
const record: AnnotationRecord = { ...request, id: 'abc-1', createdAt: '2026-12-07T00:00:00.000Z', updatedAt: '2026-12-07T00:00:00.000Z' }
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
  const create = vi.fn<NonNullable<RepositoryContext['annotations']>['create']>(async () => ({
    ...record, chapterId: null, chapterTitle: null, quote: '正文',
  }))
  const dispose = registerIpcHandlers('unused', { library: {} as never, settings: {} as never, close: vi.fn(),
    ...(useSqlite ? { annotations: { create } } : {}) })
  cleanups.push(revoke, dispose)
  const handler = transport.handlers.get(channel)!
  transport.invoke.mockImplementation((name: string, input: unknown) => transport.handlers.get(name)!(event, input))
  return { create, dispose, event, frame, handler, revoke }
}

describe('注释创建 IPC', () => {
  it('旧请求和记录、未来批注契约继续有效，新增快照和 hash 严格校验', () => {
    expect(validateV1IpcRequest(channel, request)).toBe(true)
    expect(validateV1IpcRequest(channel, { ...request, kind: 'highlight', end: request.start })).toBe(true)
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
