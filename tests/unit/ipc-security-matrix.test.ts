// @vitest-environment node
import { EventEmitter } from 'node:events'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { IpcMainInvokeEvent } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { V1_IPC_CHANNELS } from '../../src/shared/ipc'
import { IPC_CHANNELS } from '../../src/shared/ipc-contract'
import { MAX_CANONICAL_TEXT_UNITS } from '../../src/shared/models'
import { MAX_IMPORT_PATHS, MAX_LOCATOR_CFI_LENGTH, MAX_TEXT_SNIPPET_LENGTH, validateV1IpcRequest } from '../../src/shared/validation'

const electronMocks = vi.hoisted(() => {
  const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>()
  const showOpenDialog = vi.fn()
  const showSaveDialog = vi.fn()
  const writeText = vi.fn()
  const fromWebContents = vi.fn()
  return { handlers, showOpenDialog, showSaveDialog, writeText, fromWebContents }
})

const coverMocks = vi.hoisted(() => ({ selectCover: vi.fn(), prepareCover: vi.fn((x: unknown) => x) }))

vi.mock('electron', () => ({
  app: { getVersion: () => '0.5.0', isPackaged: false },
  BrowserWindow: { fromWebContents: electronMocks.fromWebContents },
  clipboard: { writeText: electronMocks.writeText },
  dialog: {
    showOpenDialog: electronMocks.showOpenDialog,
    showSaveDialog: electronMocks.showSaveDialog,
  },
  ipcMain: {
    handle: vi.fn((channel: string, listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => {
      electronMocks.handlers.set(channel, listener)
    }),
    removeHandler: vi.fn((channel: string) => {
      electronMocks.handlers.delete(channel)
    }),
  },
}))

vi.mock('../../src/main/services/covers/select', () => ({ selectCover: coverMocks.selectCover }))
vi.mock('../../src/main/services/covers/store', () => ({
  CoverStore: class {
    thumbnail = vi.fn().mockResolvedValue(null)
    replace = vi.fn().mockResolvedValue(undefined)
  },
  prepareCover: coverMocks.prepareCover,
}))

import { assertTrustedSender, trustIpcWebContents } from '../../src/main/ipc/trusted-sender'
import { registerIpcHandlers } from '../../src/main/ipc/register-ipc'
import { installUpdateChecks } from '../../src/main/services/updates/check'

const MAIN_DIR = path.resolve('dist/main')
const RENDERER_URL = pathToFileURL(path.join(MAIN_DIR, '../renderer/main_window/index.html')).href
const VALID_BOOK_ID = '11111111-1111-4111-8111-111111111111'

function makeSender(url = RENDERER_URL, register = true) {
  const frame = { url }
  const sender = Object.assign(new EventEmitter(), {
    mainFrame: frame,
    isDestroyed: () => false,
    send: vi.fn(),
  })
  const revoke = register
    ? trustIpcWebContents(sender as never, { mainBundleDirectory: MAIN_DIR, rendererName: 'main_window' })
    : () => undefined
  return {
    sender,
    frame,
    event: { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent,
    subframeEvent: { sender, senderFrame: { url } } as unknown as IpcMainInvokeEvent,
    revoke,
  }
}

afterEach(() => {
  electronMocks.handlers.clear()
  electronMocks.showOpenDialog.mockReset()
  electronMocks.showSaveDialog.mockReset()
  electronMocks.writeText.mockReset()
  electronMocks.fromWebContents.mockReset()
  coverMocks.selectCover.mockReset()
})

describe('Q07-01 trusted-sender 精确来源与配置校验', () => {
  it('生产 file:// 严格匹配完整 URL，拒绝查询串、哈希、路径穿越与异常配置', () => {
    expect(() => trustIpcWebContents({} as never, { mainBundleDirectory: 'relative/path', rendererName: 'main_window' }))
      .toThrow('Invalid trusted IPC location')
    expect(() => trustIpcWebContents({} as never, { mainBundleDirectory: MAIN_DIR, rendererName: '../escape' }))
      .toThrow('Invalid trusted IPC location')
    expect(() => trustIpcWebContents({} as never, {
      mainBundleDirectory: MAIN_DIR, rendererName: 'main_window', devServerUrl: 'file:///C:/evil.html',
    })).toThrow('Invalid trusted IPC location')
    expect(() => trustIpcWebContents({} as never, {
      mainBundleDirectory: MAIN_DIR, rendererName: 'main_window', devServerUrl: 'http://user:pass@localhost:5173',
    })).toThrow('Invalid trusted IPC location')

    const trusted = makeSender(RENDERER_URL)
    expect(() => assertTrustedSender(trusted.event)).not.toThrow()
    expect(() => assertTrustedSender(trusted.subframeEvent)).toThrow('Rejected untrusted IPC sender')

    for (const badUrl of [
      `${RENDERER_URL}?forged=1`,
      `${RENDERER_URL}#epub-ref`,
      pathToFileURL(path.join(MAIN_DIR, '../renderer/other/index.html')).href,
      'https://evil.example/index.html',
      'about:blank',
      'not-a-url',
    ]) {
      trusted.frame.url = badUrl
      expect(() => assertTrustedSender(trusted.event)).toThrow('Rejected untrusted IPC sender')
    }

    trusted.frame.url = RENDERER_URL
    expect(() => assertTrustedSender({ sender: trusted.sender, senderFrame: null } as never)).toThrow('Rejected untrusted IPC sender')
    const poisoned = {
      sender: trusted.sender,
      get senderFrame() { throw new Error('C:/private/secret') },
    }
    expect(() => assertTrustedSender(poisoned as never)).toThrow('Rejected untrusted IPC sender')

    trusted.revoke()
    expect(() => assertTrustedSender(trusted.event)).toThrow('Rejected untrusted IPC sender')
  })

  it('开发 devServerUrl 仅允许同源主帧，拒绝跨端口与跨协议', () => {
    const frame = { url: 'http://127.0.0.1:5173/index.html' }
    const sender = { mainFrame: frame }
    const revoke = trustIpcWebContents(sender as never, {
      mainBundleDirectory: MAIN_DIR, rendererName: 'main_window', devServerUrl: 'http://127.0.0.1:5173',
    })
    expect(() => assertTrustedSender({ sender, senderFrame: frame } as never)).not.toThrow()
    frame.url = 'http://127.0.0.1:5174/index.html'
    expect(() => assertTrustedSender({ sender, senderFrame: frame } as never)).toThrow('Rejected untrusted IPC sender')
    frame.url = 'https://127.0.0.1:5173/index.html'
    expect(() => assertTrustedSender({ sender, senderFrame: frame } as never)).toThrow('Rejected untrusted IPC sender')
    revoke()
  })
})

describe('Q07-01 其余 17 条 IPC 通道真实来源校验矩阵（不 mock assertTrustedSender）', () => {
  it('未注册窗口、子 iframe、外部 URL 与撤销信任后全部被拒绝', async () => {
    const library = {
      importBackend: 'sqlite' as const,
      list: vi.fn().mockResolvedValue([]),
      get: vi.fn(),
      add: vi.fn(),
      remove: vi.fn(),
      findByHash: vi.fn(),
      updateProgress: vi.fn(),
      discardImport: vi.fn(),
    }
    const settings = { get: vi.fn().mockResolvedValue({}), update: vi.fn() }
    const repositories = {
      library,
      settings,
      books: { metadata: vi.fn() },
      covers: {},
      prepareRestore: vi.fn(),
      close: vi.fn(),
    }
    const disposeIpc = registerIpcHandlers(path.resolve('tmp-profile'), repositories as never)
    const updates = installUpdateChecks(
      {
        handle: (c, l) => electronMocks.handlers.set(c, l as never),
        removeHandler: (c) => { electronMocks.handlers.delete(c) },
      },
      { isPackaged: false, getVersion: () => '0.5.0' },
    )

    try {
      const throwingChannels: ReadonlyArray<readonly [string, unknown[]]> = [
        [IPC_CHANNELS.listBooks, []],
        [IPC_CHANNELS.chooseAndImportBook, []],
        [IPC_CHANNELS.batchReport, ['batch-1', 'copy']],
        [IPC_CHANNELS.cancelBatch, ['batch-1']],
        [IPC_CHANNELS.readBook, [VALID_BOOK_ID]],
        [IPC_CHANNELS.deleteBook, [VALID_BOOK_ID]],
        [IPC_CHANNELS.updateProgress, [{ bookId: VALID_BOOK_ID, anchorOffset: 0 }]],
        [V1_IPC_CHANNELS.reader.updateProgress, [{ bookId: VALID_BOOK_ID, locator: { schemaVersion: 1, format: 'txt', offset: 0 } }]],
        [IPC_CHANNELS.getSettings, []],
        [IPC_CHANNELS.updateSettings, [{ fontSize: 18 }]],
        [IPC_CHANNELS.getBookPreferences, [VALID_BOOK_ID]],
        [IPC_CHANNELS.updateBookPreferences, [VALID_BOOK_ID, { fontSize: 22 }]],
        [V1_IPC_CHANNELS.updates.check, [{ initiatedBy: 'user' }]],
        [V1_IPC_CHANNELS.updates.prompt, [{}]],
        [V1_IPC_CHANNELS.updates.decide, [{ action: 'cancel' }]],
        [V1_IPC_CHANNELS.updates.settings, [{ action: 'read' }]],
      ]

      const deniedResultChannels: ReadonlyArray<readonly [string, unknown[]]> = [
        [V1_IPC_CHANNELS.backup.restore, [{ source: 'file-dialog', strategy: 'merge' }]],
        [V1_IPC_CHANNELS.library.cover, [{ bookId: VALID_BOOK_ID, action: 'thumbnail' }]],
        [V1_IPC_CHANNELS.library.emptyTrashStatus, [{ taskId: 'task-1' }]],
      ]

      const unregistered = makeSender(RENDERER_URL, false)
      const trusted = makeSender(RENDERER_URL, true)

      for (const [channel, args] of throwingChannels) {
        const handler = electronMocks.handlers.get(channel)
        expect(handler, `missing handler for ${channel}`).toBeTypeOf('function')
        expect(() => handler!(unregistered.event, ...args)).toThrow('Rejected untrusted IPC sender')
        expect(() => handler!(trusted.subframeEvent, ...args)).toThrow('Rejected untrusted IPC sender')
        trusted.frame.url = 'https://evil.example/'
        expect(() => handler!(trusted.event, ...args)).toThrow('Rejected untrusted IPC sender')
        trusted.frame.url = RENDERER_URL
      }

      for (const [channel, args] of deniedResultChannels) {
        const handler = electronMocks.handlers.get(channel)
        expect(handler, `missing handler for ${channel}`).toBeTypeOf('function')
        await expect(handler!(unregistered.event, ...args)).resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
        await expect(handler!(trusted.subframeEvent, ...args)).resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
        trusted.frame.url = 'https://evil.example/'
        await expect(handler!(trusted.event, ...args)).resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
        trusted.frame.url = RENDERER_URL
      }

      trusted.revoke()
      for (const [channel, args] of throwingChannels) {
        expect(() => electronMocks.handlers.get(channel)!(trusted.event, ...args)).toThrow('Rejected untrusted IPC sender')
      }
      for (const [channel, args] of deniedResultChannels) {
        await expect(electronMocks.handlers.get(channel)!(trusted.event, ...args)).resolves.toMatchObject({
          ok: false, error: { code: 'PERMISSION_DENIED' },
        })
      }
      expect(library.list).not.toHaveBeenCalled()
      expect(library.updateProgress).not.toHaveBeenCalled()
      expect(settings.update).not.toHaveBeenCalled()
    } finally {
      updates.dispose()
      await disposeIpc()
    }
  })
})

describe('Q07-01 参数校验、异步复查与原型/稀疏数组边界', () => {
  it('严格校验 bookId、progress:update、settings:update、drop 路径、稀疏数组与对话框后信任撤销', async () => {
    const library = {
      importBackend: 'sqlite' as const,
      list: vi.fn().mockResolvedValue([]),
      get: vi.fn(),
      add: vi.fn(),
      remove: vi.fn(),
      findByHash: vi.fn(),
      updateProgress: vi.fn(),
      discardImport: vi.fn(),
    }
    const settings = { get: vi.fn(), update: vi.fn(), getBookPreferences: vi.fn(), updateBookPreferences: vi.fn() }
    const repositories = {
      library,
      settings,
      books: { metadata: vi.fn() },
      covers: {},
      prepareRestore: vi.fn(),
      close: vi.fn(),
    }
    const disposeIpc = registerIpcHandlers(path.resolve('tmp-profile'), repositories as never)
    const trusted = makeSender(RENDERER_URL, true)

    try {
      // 1. 伪 UUID（36 个连字符）被 book:read / book:delete / progress:update 拒绝
      const fakeId = '-'.repeat(36)
      await expect(electronMocks.handlers.get(IPC_CHANNELS.readBook)!(trusted.event, fakeId))
        .resolves.toMatchObject({ ok: false })
      await expect(electronMocks.handlers.get(IPC_CHANNELS.deleteBook)!(trusted.event, fakeId))
        .resolves.toMatchObject({ ok: false })

      // 2. progress:update 拒绝数组、多余字段、负数/小数/越界 anchorOffset、超长 cfi/quote
      const updateProgress = electronMocks.handlers.get(IPC_CHANNELS.updateProgress)!
      const badProgressPayloads = [
        [],
        Object.assign([], { bookId: VALID_BOOK_ID, anchorOffset: 0 }),
        { bookId: fakeId, anchorOffset: 0 },
        { bookId: VALID_BOOK_ID, anchorOffset: -1 },
        { bookId: VALID_BOOK_ID, anchorOffset: 1.5 },
        { bookId: VALID_BOOK_ID, anchorOffset: MAX_CANONICAL_TEXT_UNITS + 1 },
        { bookId: VALID_BOOK_ID, anchorOffset: 0, extra: true },
        {
          bookId: VALID_BOOK_ID,
          anchorOffset: 0,
          locator: { schemaVersion: 1, format: 'epub', cfi: `epubcfi(/6/2!/${'a'.repeat(MAX_LOCATOR_CFI_LENGTH)})`, offset: 0 },
        },
        {
          bookId: VALID_BOOK_ID,
          anchorOffset: 0,
          locator: { schemaVersion: 1, format: 'txt', offset: 0, quote: { exact: 'x'.repeat(MAX_TEXT_SNIPPET_LENGTH + 1) } },
        },
      ]
      for (const payload of badProgressPayloads) {
        await expect(updateProgress(trusted.event, payload)).resolves.toMatchObject({ ok: false })
      }
      expect(library.updateProgress).not.toHaveBeenCalled()

      // 3. settings:update 拒绝 Date、非 plain 原型及多余 __proto__ 键
      const updateSettings = electronMocks.handlers.get(IPC_CHANNELS.updateSettings)!
      await expect(updateSettings(trusted.event, new Date())).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
      await expect(updateSettings(trusted.event, JSON.parse('{"fontSize":18,"__proto__":{"polluted":true}}')))
        .resolves.toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
      expect(settings.update).not.toHaveBeenCalled()

      // 4. book:choose-and-import (drop) 拒绝稀疏数组、超过 MAX_IMPORT_PATHS、含 NUL 字节的路径
      const chooseImport = electronMocks.handlers.get(IPC_CHANNELS.chooseAndImportBook)!
      const sparsePaths = new Array<string>(2)
      sparsePaths[0] = path.resolve('a.txt')
      await expect(chooseImport(trusted.event, 'drop', sparsePaths)).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
      const tooMany = Array.from({ length: MAX_IMPORT_PATHS + 1 }, (_, i) => path.resolve(`book-${i}.txt`))
      await expect(chooseImport(trusted.event, 'drop', tooMany)).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
      await expect(chooseImport(trusted.event, 'drop', [path.resolve('a.txt') + '\0.txt']))
        .resolves.toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })

      // 5. book:choose-and-import 在对话框返回后如果窗口已撤销信任，必须中止而不发起导入
      const dialogTrusted = makeSender(RENDERER_URL, true)
      electronMocks.showOpenDialog.mockImplementationOnce(async () => {
        dialogTrusted.revoke()
        return { canceled: false, filePaths: [path.resolve('never-imported.txt')] }
      })
      await expect(chooseImport(dialogTrusted.event)).resolves.toMatchObject({ ok: false })
      expect(library.findByHash).not.toHaveBeenCalled()

      // 6. library:v1:cover 在选图期间窗口失信应返回 PERMISSION_DENIED 而非 STORAGE_FAILED
      const coverTrusted = makeSender(RENDERER_URL, true)
      coverMocks.selectCover.mockImplementationOnce(async () => {
        coverTrusted.revoke()
        return { bytes: Buffer.from('png'), mimeType: 'image/png' }
      })
      await expect(electronMocks.handlers.get(V1_IPC_CHANNELS.library.cover)!(coverTrusted.event, {
        bookId: VALID_BOOK_ID, action: 'choose',
      })).resolves.toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })

      // 7. V1 schema 拒绝非 plain 对象（Date）及 backup:v1:restore 的稀疏 choices 数组
      expect(validateV1IpcRequest(V1_IPC_CHANNELS.updates.prompt, new Date())).toBe(false)
      const sparseChoices = new Array<{ index: number; prefer: 'incoming' }>(2)
      sparseChoices[0] = { index: 0, prefer: 'incoming' }
      expect(validateV1IpcRequest(V1_IPC_CHANNELS.backup.restore, {
        action: 'confirm',
        sessionId: VALID_BOOK_ID,
        choices: sparseChoices,
      })).toBe(false)
    } finally {
      await disposeIpc()
    }
  })
})
