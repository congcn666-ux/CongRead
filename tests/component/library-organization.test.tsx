import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { OrganizeDialog } from '../../src/renderer/features/library/OrganizeDialog'
import type { ShelfBook } from '../../src/shared/domain'

const book: ShelfBook = {
  id: 'b', title: '山', author: null, status: 'reading', percentage: 42,
  importedAt: '2026-01-01T00:00:00Z', lastReadAt: null, tagIds: [],
}
const failure = { ok: false, error: { message: '写入失败' } }
function setup(empty = false) {
  const library = { organize: vi.fn(), saveTag: vi.fn(), deleteTag: vi.fn() }
  vi.stubGlobal('congRead', { library })
  const proto = HTMLDialogElement.prototype
  proto.showModal = function () { this.open = true }
  proto.close = function () { this.open = false }
  const onChange = vi.fn()
  const onClose = vi.fn()
  const tag = { id: 't', name: '文学', createdAt: book.importedAt, updatedAt: book.importedAt }
  const data = { books: new Map([[book.id, book]]), tags: new Map(empty ? [] : [[tag.id, tag] as const]) }
  render(<OrganizeDialog {...{ book, data, onChange, onClose }} />)
  return { library, onChange, onClose, data }
}
afterEach(() => vi.unstubAllGlobals())

it('keeps the draft after failure and publishes both fields only after retry', async () => {
  const { library, onChange, onClose, data } = setup()
  library.organize.mockResolvedValueOnce(failure).mockResolvedValueOnce({ ok: true, value: { status: 'finished', tagIds: ['t'] } })
  fireEvent.change(screen.getByLabelText('阅读状态'), { target: { value: 'finished' } })
  fireEvent.click(screen.getByLabelText('文学'))
  fireEvent.click(screen.getByText('保存'))
  await screen.findByText('写入失败')
  expect(onChange).not.toHaveBeenCalled()
  expect(onClose).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText('保存'))
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
  expect(library.organize).toHaveBeenLastCalledWith({ bookId: 'b', status: 'finished', tagIds: ['t'] })
  expect(onChange.mock.calls[0][0].books.get('b')).toEqual({ ...book, status: 'finished', tagIds: ['t'] })
  expect(data.books.get('b')).toEqual(book)
})

it('rejects oversized names locally and never selects a rejected tag', async () => {
  const { library, onChange } = setup(true)
  expect(screen.getByText(/还没有标签/)).toBeTruthy()
  library.saveTag.mockResolvedValue(failure)
  for (const name of ['山'.repeat(101), '重复']) {
    fireEvent.change(screen.getByLabelText('标签名称'), { target: { value: name } })
    fireEvent.click(screen.getByText('新建标签'))
    await screen.findByText(name === '重复' ? '写入失败' : /请输入 1 至 100/)
  }
  expect(library.saveTag).toHaveBeenCalledOnce()
  expect(screen.getByText('已选 0 项')).toBeTruthy()
  expect(onChange).not.toHaveBeenCalled()
})

it('retains checked tags if global deletion fails', async () => {
  const { library, onChange } = setup()
  library.deleteTag.mockResolvedValue(failure)
  fireEvent.click(screen.getByLabelText('文学'))
  fireEvent.click(screen.getByText('删除'))
  fireEvent.click(screen.getByText('确认删除'))
  await screen.findByText('写入失败')
  expect(screen.getByLabelText('文学')).toBeChecked()
  expect(onChange).not.toHaveBeenCalled()
})
