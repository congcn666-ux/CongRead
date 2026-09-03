// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { IPC_CHANNELS, type CongReadApi } from '../../src/shared/ipc-contract'
import { V1_IPC_CHANNELS } from '../../src/shared/ipc'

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
      'annotations', 'backup', 'chooseAndImportBook', 'confirmClose', 'deleteBook',
      'getSettings', 'library', 'listBooks', 'onBeforeClose', 'readBook', 'reader',
      'updateProgress', 'updateSettings', 'updates',
    ].sort())
    expect(Object.keys(api.library).sort()).toEqual(['importFiles', 'list'])
    expect(Object.keys(api.reader).sort()).toEqual(['open', 'updateProgress'])
    expect(Object.keys(api.annotations).sort()).toEqual(['create', 'list'])
    expect(Object.keys(api.backup).sort()).toEqual(['create', 'restore'])
    expect(Object.keys(api.updates)).toEqual(['check'])
    expect([
      api.library, api.reader, api.annotations, api.backup, api.updates,
    ].every(Object.isFrozen)).toBe(true)
  })

  it('没有任意文件、Node 或通用 IPC 入口', () => {
    const api = exposedApi() as unknown as Record<string, unknown>
    for (const forbidden of ['fs', 'readFile', 'writeFile', 'openPath', 'require', 'invoke', 'send']) {
      expect(api).not.toHaveProperty(forbidden)
    }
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
  })

  it('旧 MVP 方法继续使用原有白名单 channel', async () => {
    electronMock.invoke.mockResolvedValueOnce({ ok: true, value: [] })
    await exposedApi().listBooks()
    expect(electronMock.invoke).toHaveBeenCalledWith(IPC_CHANNELS.listBooks)
  })
})
