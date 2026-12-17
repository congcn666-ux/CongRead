// @vitest-environment node
import { EventEmitter } from 'node:events'
import type { IpcMainInvokeEvent } from 'electron'
import { expect, it, vi } from 'vitest'
import { batchHandlers } from '../../src/main/ipc/batch-handlers'
import type { BookImportService } from '../../src/main/services/book-import-service'

vi.mock('electron', () => ({ dialog: { showOpenDialog: async () => ({
  canceled: false, filePaths: ['/private/a.txt', '/private/b.txt', '/private/c.txt'],
}) } }))
vi.mock('../../src/main/ipc/trusted-sender', () => ({ assertTrustedSender: vi.fn() }))

it('仅发起窗口可取消当前批次，关闭时等待已进入提交的项目', async () => {
  const send = vi.fn()
  const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false, send })
  const event = { sender } as unknown as IpcMainInvokeEvent
  let publish!: () => void
  const committed = new Promise<void>(resolve => { publish = resolve })
  const read = vi.fn(async (_path: string, { signal }: { signal: AbortSignal }) => {
    await committed
    return { title: '已提交', aborted: signal.aborted }
  })
  const batch = batchHandlers({ import: read } as unknown as BookImportService)
  const result = batch.choose(event)
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2))
  const { id } = send.mock.calls[0]![1]
  expect(await batch.cancel({} as IpcMainInvokeEvent, id)).toEqual({ ok: true, value: false })
  expect(await batch.cancel(event, 'old')).toEqual({ ok: true, value: false })
  expect(read.mock.calls[0]![1].signal.aborted).toBe(false)
  expect(await batch.cancel(event, id)).toEqual({ ok: true, value: true })
  expect(read.mock.calls[0]![1].signal.aborted).toBe(true)
  const closed = vi.fn()
  const pending = batch.close()!.then(closed)
  await Promise.resolve()
  expect(closed).not.toHaveBeenCalled()
  publish()
  await pending
  expect(await result).toMatchObject({ ok: true, value: [
    { ok: true }, { ok: true }, { ok: false, error: { code: 'CANCELLED' } },
  ] })
  expect(JSON.stringify(send.mock.calls)).not.toContain('private')
  expect(sender.listenerCount('destroyed')).toBe(0)
  expect(await batch.choose(event)).toMatchObject({ ok: false })
})
