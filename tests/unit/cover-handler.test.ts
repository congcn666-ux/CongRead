// @vitest-environment node
import type { IpcMainInvokeEvent } from 'electron'
import { expect, it, vi } from 'vitest'
import { AppError } from '../../src/main/services/errors'
import { coverHandler } from '../../src/main/ipc/cover-handler'
import type { RepositoryContext } from '../../src/main/services/repository-contracts'

const mocks = vi.hoisted(() => ({ replace: vi.fn(), choose: vi.fn() }))
vi.mock('../../src/main/ipc/trusted-sender', () => ({ assertTrustedSender: vi.fn() }))
vi.mock('../../src/main/services/covers/select', () => ({ selectCover: mocks.choose }))
vi.mock('../../src/main/services/covers/store', () => ({
  CoverStore: class { replace = mocks.replace },
  prepareCover: (item: unknown) => item,
}))

it('选择的封面不跨窗口或书籍，保存失败可重试，成功后禁止重复消费', async () => {
  const event = { sender: {} } as IpcMainInvokeEvent
  const bookId = '11111111-1111-4111-8111-111111111111'
  const selected = { thumbnail: Buffer.from('PNG'), bytes: Buffer.from('private') }
  const committed = vi.fn()
  const handler = coverHandler('/profile', { covers: {}, books: { metadata: vi.fn() } } as unknown as RepositoryContext,
    () => false, committed)
  const request = { bookId, action: 'save', mode: 'selected', metadata: { title: ' 春 ', author: ' ', description: null } }
  mocks.choose.mockResolvedValueOnce(selected).mockResolvedValueOnce(null)
  expect(await handler(event, { bookId, action: 'choose' })).toEqual({ ok: true, value: 'data:image/png;base64,UE5H' })
  expect(await handler(event, { bookId, action: 'choose' })).toEqual({ ok: true, value: null })
  expect(await handler({ sender: {} } as IpcMainInvokeEvent, request)).toMatchObject({ ok: false })
  expect(await handler(event, { ...request, bookId: '22222222-2222-4222-8222-222222222222' })).toMatchObject({ ok: false })
  for (const metadata of [{ title: '字'.repeat(1001) }, { author: '字'.repeat(1001) }, { description: '字'.repeat(100_001) }]) {
    expect(await handler(event, { ...request, metadata: { ...request.metadata, ...metadata } }))
      .toMatchObject({ error: { code: 'INVALID_REQUEST' } })
  }
  expect(mocks.replace).not.toHaveBeenCalled()
  mocks.replace.mockRejectedValueOnce(new Error('/private/forbidden'))
  const failed = await handler(event, request)
  expect(failed).toMatchObject({ error: { code: 'STORAGE_FAILED' } })
  expect(JSON.stringify(failed)).not.toContain('private')
  expect(committed).not.toHaveBeenCalled()
  expect(await handler(event, request)).toEqual({ ok: true, value: null })
  expect(committed).toHaveBeenCalledExactlyOnceWith(bookId)
  expect(mocks.replace).toHaveBeenCalledWith(bookId, selected, { title: '春', author: null, description: null })
  expect(await handler(event, request)).toMatchObject({ ok: false })
  await handler(event, { bookId, action: 'choose', filePath: '/forged' })
  expect(mocks.choose).toHaveBeenCalledTimes(2)
  mocks.choose.mockRejectedValueOnce(new AppError('INVALID_REQUEST', '/private/original.png'))
  const invalid = await handler(event, { bookId, action: 'choose' })
  expect(invalid).toMatchObject({ error: { code: 'INVALID_REQUEST' } })
  expect(JSON.stringify(invalid)).not.toContain('private')
})
