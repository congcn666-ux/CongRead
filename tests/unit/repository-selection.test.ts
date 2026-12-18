// @vitest-environment node
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const handle = vi.hoisted(() => vi.fn())
const removeHandler = vi.hoisted(() => vi.fn())
vi.mock('electron', () => ({ ipcMain: { handle, removeHandler }, dialog: { showOpenDialog: vi.fn() } }))

import { registerIpcHandlers } from '../../src/main/ipc/register-ipc'
import { trustIpcWebContents } from '../../src/main/ipc/trusted-sender'
import { IPC_CHANNELS } from '../../src/shared/ipc-contract'
import { V1_IPC_CHANNELS } from '../../src/shared/ipc'
import { DEFAULT_READER_SETTINGS } from '../../src/shared/models'

const roots: string[] = []
afterEach(async () => {
  handle.mockReset()
  removeHandler.mockReset()
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('Repository 生产选择边界', () => {
  it('DB-07 前注册仍选择旧 JSON，不创建空 SQLite 或修改 legacy 数据', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'congread-repository-selection-'))
    roots.push(root)
    const libraryPath = path.join(root, 'library.json')
    const settingsPath = path.join(root, 'settings.json')
    const library = '{"schemaVersion":1,"books":[]}'
    const settings = '{"schemaVersion":1,"reader":{"fontSize":20}}'
    await writeFile(libraryPath, library, 'utf8')
    await writeFile(settingsPath, settings, 'utf8')

    const close = registerIpcHandlers(root)
    close()
    expect(handle).toHaveBeenCalledWith(IPC_CHANNELS.switchEncoding, expect.any(Function))
    expect(handle).toHaveBeenCalledWith(IPC_CHANNELS.cancelEncoding, expect.any(Function))
    for (const channel of Object.values(V1_IPC_CHANNELS.annotations)) {
      expect(handle).toHaveBeenCalledWith(channel, expect.any(Function))
    }
    expect(removeHandler.mock.calls).toEqual(handle.mock.calls.map(([channel]) => [channel]).reverse())
    expect(await readFile(libraryPath, 'utf8')).toBe(library)
    expect(await readFile(settingsPath, 'utf8')).toBe(settings)
    await expect(stat(path.join(root, 'congread.sqlite'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('JSON 回退的设置 IPC 校验局部更新、保留其它字段并支持字体重置', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'congread-repository-selection-'))
    roots.push(root)
    const settingsPath = path.join(root, 'settings.json')
    await writeFile(settingsPath, JSON.stringify({ schemaVersion: 1, reader: { fontSize: 26 } }))
    const dispose = registerIpcHandlers(root)
    const frame = { url: 'http://localhost:15231/reader' }
    const sender = { mainFrame: frame }
    const event = { sender, senderFrame: frame }
    const revoke = trustIpcWebContents(sender as never, {
      mainBundleDirectory: path.resolve('.vite/build'), rendererName: 'main_window', devServerUrl: frame.url,
    })
    const [, get] = handle.mock.calls.find(([channel]) => channel === IPC_CHANNELS.getSettings)!
    const [, update] = handle.mock.calls.find(([channel]) => channel === IPC_CHANNELS.updateSettings)!
    try {
      const initial = { ...DEFAULT_READER_SETTINGS, fontSize: 26 }
      await expect(get(event)).resolves.toEqual({ ok: true, value: initial })
      await expect(update(event, { themeMode: 'sepia' })).resolves.toEqual({
        ok: true, value: { ...initial, themeMode: 'sepia' },
      })
      const format = { fontFamily: '思源宋体', lineHeight: 2.1, paragraphSpacing: 0, contentWidth: 900, textAlign: 'justify' }
      await expect(update(event, format)).resolves.toEqual({
        ok: true, value: { ...initial, ...format, themeMode: 'sepia' },
      })

      const current = { ...initial, ...format, fontFamily: null, fontSize: 28, themeMode: 'sepia', readingMode: 'paged' as const }
      await expect(update(event, { fontFamily: null, fontSize: 27.5, readingMode: 'paged' })).resolves.toEqual({ ok: true, value: current })
      const persisted = await readFile(settingsPath)
      for (const input of [
        {}, { contentWidth: undefined }, { themeMode: 'eye-care' }, { themeMode: null }, { fontSize: 99, themeMode: 'dark' },
        { readingMode: 'fixed' }, { readingMode: null },
        { fontFamily: '' }, { lineHeight: Number.NaN }, { paragraphSpacing: -1 }, { contentWidth: 300.5 },
        { textAlign: 'center' }, { lineHeight: 2, unknown: true },
      ]) {
        await expect(update(event, input)).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
      }
      expect(await readFile(settingsPath)).toEqual(persisted)
      await expect(get(event)).resolves.toEqual({ ok: true, value: current })
    } finally {
      revoke()
      dispose()
    }
  })

  it('部分 IPC 注册失败时逆序撤销已注册通道并立即关闭共享仓储', () => {
    const close = vi.fn()
    const repositories = {
      library: {} as never,
      settings: {} as never,
      close,
    }
    handle.mockImplementationOnce(() => undefined)
      .mockImplementationOnce(() => undefined)
      .mockImplementationOnce(() => { throw new Error('duplicate handler') })

    expect(() => registerIpcHandlers('unused', repositories)).toThrow('duplicate handler')
    expect(removeHandler.mock.calls.map(([channel]) => channel)).toEqual(['book:choose-and-import', 'library:list'])
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('IPC disposer 幂等撤销全部 handler 且单次关闭 SQLite 上下文', () => {
    const closeRepository = vi.fn()
    const repositories = {
      library: {} as never,
      settings: {} as never,
      close: closeRepository,
    }
    const dispose = registerIpcHandlers('unused', repositories)
    dispose()
    dispose()
    expect(removeHandler.mock.calls).toEqual(handle.mock.calls.map(([channel]) => [channel]).reverse())
    expect(closeRepository).toHaveBeenCalledTimes(1)
  })
})
