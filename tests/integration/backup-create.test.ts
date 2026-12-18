// @vitest-environment node
import path from 'node:path'
import type { IpcMainInvokeEvent } from 'electron'
import { expect, it, vi } from 'vitest'
import { backupCreateHandler } from '../../src/main/ipc/backup-create'
import { trustIpcWebContents } from '../../src/main/ipc/trusted-sender'

const show = vi.hoisted(() => vi.fn())
vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: () => 'owner' }, dialog: { showSaveDialog: show }, app: { getVersion: () => '0.3.0' },
}))

it('只接受受信主框架的对话框请求，取消不写，阻止重入，响应不含路径', async () => {
  const frame = { url: 'http://localhost:1234/reader' }
  const event = { senderFrame: frame, sender: { mainFrame: frame } } as unknown as IpcMainInvokeEvent
  const revoke = trustIpcWebContents(event.sender, { mainBundleDirectory: path.resolve('.vite/build'),
    rendererName: 'main_window', devServerUrl: frame.url })
  const save = vi.fn()
  const handler = backupCreateHandler('profile', save, () => false)
  const input = { destination: 'file-dialog' }
  const filePath = path.resolve('secret.congread-backup')
  expect(await handler(event, { ...input, filePath })).toMatchObject({ ok: false })
  expect(show).not.toHaveBeenCalled()
  show.mockResolvedValueOnce({ canceled: true }).mockResolvedValue({ canceled: false, filePath })
  expect(await handler(event, input)).toMatchObject({ error: { code: 'CANCELLED' } })
  expect(save).not.toHaveBeenCalled()
  const pending = handler(event, input)
  expect(await handler(event, input)).toMatchObject({ error: { code: 'CONFLICT' } })
  expect(await pending).toEqual({ ok: true, value: { backupId: expect.any(String) } })
  expect(save).toHaveBeenCalledWith('profile', filePath, '0.3.0', expect.any(Function))
  revoke()
  expect(await handler(event, input)).toMatchObject({ error: { code: 'PERMISSION_DENIED' } })
})
