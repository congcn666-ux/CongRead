// @vitest-environment node
import { EventEmitter } from 'node:events'
import type { IpcMainInvokeEvent } from 'electron'
import { expect, it, vi } from 'vitest'
import { batchHandlers } from '../../src/main/ipc/batch-handlers'
import type { BookImportService } from '../../src/main/services/book-import-service'

const writeText = vi.hoisted(() => vi.fn())
vi.mock('electron', () => ({ clipboard: { writeText }, dialog: { showOpenDialog: async () => ({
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
  const batch = batchHandlers({ import: read } as unknown as BookImportService, '/profile')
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

it('剪贴板只收到当前窗口的序号和错误码，拒绝过期批次和其他窗口', async () => {
  const send = vi.fn()
  const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false, send })
  const event = { sender } as unknown as IpcMainInvokeEvent
  const read = vi.fn().mockRejectedValue(new Error('/private/a.txt'))
  const batch = batchHandlers({ import: read } as unknown as BookImportService, '/profile')
  const response = await batch.choose(event)
  expect(JSON.stringify([response, send.mock.calls])).not.toContain('/private/')
  const { id } = send.mock.calls[0]![1]
  await batch.report(event, 'expired', 'copy')
  await batch.report({} as IpcMainInvokeEvent, id, 'copy')
  expect(writeText).not.toHaveBeenCalled()
  expect(await batch.report(event, id, 'copy')).toEqual({ ok: true, value: true })
  expect(writeText).toHaveBeenCalledWith('1\tSTORAGE_FAILED\n2\tSTORAGE_FAILED\n3\tSTORAGE_FAILED')
})

it('主进程拒绝畸形拖入，重新校验相对路径且不交给书籍读取器', async () => {
  const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false, send: vi.fn() })
  const event = { sender } as unknown as IpcMainInvokeEvent
  const read = vi.fn()
  const batch = batchHandlers({ import: read, formats: ['txt'] } as unknown as BookImportService, '/profile')
  for (const paths of [undefined, [], 'file.txt', [null], [{ path: 'forged.txt' }]]) {
    expect(await batch.choose(event, 'drop', paths)).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
  }
  expect(await batch.choose(event, 'drop', ['../forged.txt'])).toMatchObject({
    ok: true, value: [{ ok: false, name: 'forged.txt', error: { code: 'INVALID_REQUEST' } }],
  })
  expect(read).not.toHaveBeenCalled()
})

it('仅原窗口能重试当前失败项，旧批次不能再次提交', async () => {
  const send = vi.fn()
  const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false, send })
  const event = { sender } as unknown as IpcMainInvokeEvent
  const read = vi.fn().mockRejectedValueOnce(new Error('missing')).mockResolvedValue({ title: '正常' })
  const batch = batchHandlers({ import: read } as unknown as BookImportService, '/profile')
  await batch.choose(event)
  const { id } = send.mock.calls[0]![1]
  expect(await batch.choose({} as IpcMainInvokeEvent, 'retry', id)).toMatchObject({ ok: false })
  expect(await batch.choose(event, 'retry', 'old')).toMatchObject({ ok: false })
  expect(await batch.choose(event, 'retry', id)).toMatchObject({ ok: true, value: [{ ok: true }] })
  expect(read).toHaveBeenCalledTimes(4)
  expect(read.mock.calls[3][0]).toBe('/private/a.txt')
  expect(await batch.choose(event, 'retry', id)).toMatchObject({ ok: false })
})
