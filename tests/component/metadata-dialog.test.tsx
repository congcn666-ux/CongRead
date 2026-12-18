import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { MetadataDialog } from '../../src/renderer/features/library/MetadataDialog'
import type { BookMetadata } from '../../src/shared/domain'
import type { BookCoverResponse, BookMetadataResponse } from '../../src/shared/ipc'
import type { CongReadApi } from '../../src/shared/ipc-contract'
import type { Book } from '../../src/shared/models'

const book: Book = {
  id: '11111111-1111-4111-8111-111111111111', title: '现有书名', originalFileName: 'book.txt', originalPath: '',
  sourceEncoding: 'utf-8', contentHash: 'a'.repeat(64), contentLength: 20,
  importedAt: '2026-12-11T00:00:00.000Z', lastReadAt: null,
  progress: { anchorOffset: 0, percentage: 0, updatedAt: null },
}
const current = { title: book.title, author: '现有作者', description: '现有简介' }
const imported = { title: '导入书名', author: null, description: '导入简介' }
const snapshot = (currentValue: BookMetadata = current): BookMetadataResponse => ({
  ok: true, value: { current: currentValue, imported },
})
const coverResponse = (value: string | null): BookCoverResponse => ({ ok: true, value })
const failure = { ok: false, error: { code: 'STORAGE_FAILED', message: '保存失败，请重试。' } } as const
const stored = 'data:image/png;base64,c3RvcmVk'
const selected = 'data:image/png;base64,c2VsZWN0ZWQ='
const prototype = HTMLDialogElement.prototype
const { showModal, close } = prototype

beforeEach(() => {
  prototype.showModal = function () { this.open = true }
  prototype.close = function () { this.open = false }
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  prototype.showModal = showModal
  prototype.close = close
})

function setup(read = snapshot(), thumbnail = coverResponse(null)) {
  const metadata = vi.fn<CongReadApi['library']['metadata']>().mockResolvedValue(read)
  const cover = vi.fn<CongReadApi['library']['cover']>().mockResolvedValue(thumbnail)
  const onClose = vi.fn()
  const onSaved = vi.fn()
  vi.stubGlobal('congRead', { library: { metadata, cover } })
  const view = render(<MetadataDialog {...{ book, onClose, onSaved }} />)
  return { metadata, cover, onClose, onSaved, ...view }
}

const button = (name: string) => screen.getByRole('button', { name })
const loaded = () => waitFor(() => expect(button('保存')).toBeEnabled())
const field = (name: string) => screen.getByRole('textbox', { name })
const edit = (name: string, value: string) => fireEvent.change(field(name), { target: { value } })

it('读取当前元数据，校验书名，纯文本保存保留原封面', async () => {
  const { metadata, cover, onClose, onSaved } = setup()
  expect(screen.getByRole('dialog', { name: '书籍信息' })).toBeVisible()
  expect(button('保存')).toBeDisabled()
  await loaded()
  expect(field('书名')).toHaveValue(current.title)
  expect(field('作者')).toHaveValue(current.author)
  expect(field('简介')).toHaveValue(current.description)
  expect(screen.getByRole('img', { name: '默认封面预览' })).toBeVisible()

  edit('书名', '  ')
  fireEvent.click(button('保存'))
  expect(screen.getByRole('alert')).toHaveTextContent('请输入书名。')
  expect(metadata).toHaveBeenCalledExactlyOnceWith({ bookId: book.id, action: 'read' })
  edit('书名', '  新书名  ')
  edit('作者', '  ')
  edit('简介', ' 简介第一行\n简介第二行 ')
  const saved = { title: '新书名', author: null, description: '简介第一行\n简介第二行' }
  metadata.mockResolvedValueOnce(snapshot(saved))
  fireEvent.click(button('保存'))

  await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
  expect(metadata).toHaveBeenLastCalledWith({ bookId: book.id, action: 'save', metadata: saved })
  expect(cover).toHaveBeenCalledExactlyOnceWith({ bookId: book.id, action: 'thumbnail' })
  expect(onSaved).toHaveBeenCalledExactlyOnceWith('新书名')
})

it('恢复导入值只更新预览草稿，确认后才保存', async () => {
  const { metadata, onSaved } = setup()
  await loaded()
  edit('书名', '未保存改名')
  fireEvent.click(button('恢复导入值'))
  expect(field('书名')).toHaveValue(imported.title)
  expect(field('作者')).toHaveValue('')
  expect(field('简介')).toHaveValue(imported.description)
  expect(metadata).toHaveBeenCalledOnce()
  expect(onSaved).not.toHaveBeenCalled()

  metadata.mockResolvedValueOnce(snapshot(imported))
  fireEvent.click(button('保存'))
  await waitFor(() => expect(onSaved).toHaveBeenCalledExactlyOnceWith(imported.title))
  expect(metadata).toHaveBeenLastCalledWith({ bookId: book.id, action: 'save', metadata: imported })
})

it('损坏缩略图降级，选择新封面后提交失败保留完整草稿供重试', async () => {
  const { metadata, cover, onSaved, onClose } = setup(snapshot(), coverResponse(stored))
  await loaded()
  expect(screen.getByRole('img', { name: '封面预览' })).toHaveAttribute('src', stored)
  fireEvent.error(screen.getByRole('img', { name: '封面预览' }))
  expect(screen.getByRole('img', { name: '默认封面预览' })).toBeVisible()

  edit('作者', '新作者')
  cover.mockResolvedValueOnce(coverResponse(selected))
  fireEvent.click(button('选择封面'))
  expect(await screen.findByRole('img', { name: '封面预览' })).toHaveAttribute('src', selected)
  expect(cover).toHaveBeenLastCalledWith({ bookId: book.id, action: 'choose' })
  const expected = { bookId: book.id, action: 'save', mode: 'selected', metadata: { ...current, author: '新作者' } }
  cover.mockResolvedValueOnce(failure).mockResolvedValueOnce(coverResponse(null))
  fireEvent.click(button('保存'))
  expect(await screen.findByRole('alert')).toHaveTextContent(failure.error.message)
  expect(cover).toHaveBeenLastCalledWith(expected)
  expect(field('作者')).toHaveValue('新作者')
  expect(screen.getByRole('img', { name: '封面预览' })).toHaveAttribute('src', selected)
  expect(onClose).not.toHaveBeenCalled()
  expect(onSaved).not.toHaveBeenCalled()

  fireEvent.click(button('保存'))
  await waitFor(() => expect(onSaved).toHaveBeenCalledExactlyOnceWith(current.title))
  expect(cover).toHaveBeenLastCalledWith(expected)
  expect(metadata).toHaveBeenCalledOnce()
})

it('预览默认封面后，使用清除封面路径与元数据一起提交', async () => {
  const { cover, metadata, onSaved } = setup(snapshot(), coverResponse(stored))
  await loaded()
  fireEvent.click(button('使用默认封面'))
  expect(screen.getByRole('img', { name: '默认封面预览' })).toBeVisible()
  expect(cover).toHaveBeenCalledOnce()
  edit('简介', '使用默认封面')
  cover.mockResolvedValueOnce(coverResponse(null))
  fireEvent.click(button('保存'))
  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce())
  expect(cover).toHaveBeenLastCalledWith({
    bookId: book.id, action: 'save', mode: 'default', metadata: { ...current, description: '使用默认封面' },
  })
  expect(metadata).toHaveBeenCalledOnce()
})

it('取消系统选图保留已有草稿，取消编辑丢弃临时选择', async () => {
  const { metadata, cover, onSaved, onClose, unmount } = setup()
  await loaded()
  cover.mockResolvedValueOnce(coverResponse(selected)).mockResolvedValueOnce(coverResponse(null))
  fireEvent.click(button('选择封面'))
  await screen.findByRole('img', { name: '封面预览' })
  await act(async () => { fireEvent.click(button('选择封面')) })
  expect(screen.getByRole('img', { name: '封面预览' })).toHaveAttribute('src', selected)
  fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }))
  expect(onClose).toHaveBeenCalledOnce()
  expect(cover).toHaveBeenLastCalledWith({ bookId: book.id, action: 'discard' })
  expect(metadata).toHaveBeenCalledOnce()
  expect(onSaved).not.toHaveBeenCalled()
  unmount()
  expect(cover.mock.calls.filter(([request]) => request.action === 'discard')).toHaveLength(1)
})

it('读入失败时禁止编辑，可重试，封面读取失败单独降级', async () => {
  const readFailure = { ok: false, error: { code: 'STORAGE_FAILED', message: '读取元数据失败。' } } as const
  const { metadata, cover } = setup(readFailure, failure)
  expect(await screen.findByRole('alert')).toHaveTextContent(readFailure.error.message)
  expect(field('书名')).toBeDisabled()
  expect(button('保存')).toBeDisabled()
  expect(button('取消')).toBeEnabled()
  metadata.mockResolvedValueOnce(snapshot())
  fireEvent.click(button('重试'))
  await loaded()
  expect(screen.getByRole('img', { name: '默认封面预览' })).toBeVisible()
  expect(screen.queryByRole('alert')).toBeNull()
  expect(cover).toHaveBeenCalledOnce()
})
