import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { TrashBook } from '../../src/shared/domain'
import { TrashPage } from '../../src/renderer/pages/TrashPage'

const trashPage = vi.fn()
const restoreBook = vi.fn()
const purgeBook = vi.fn()
const first = { id: 'first', title: '山间来信', author: '周山', deletedAt: '2026-12-18T01:02:03.000Z' }
const second = { id: 'second', title: '潮汐', author: null, deletedAt: '2026-12-18T00:00:00.000Z' }
const cursor = `${first.deletedAt}|${first.id}`

function page(items: TrashBook[], nextCursor: string | null = null) {
  return { ok: true, value: { items, nextCursor } }
}

beforeEach(() => {
  trashPage.mockReset()
  restoreBook.mockReset()
  purgeBook.mockReset()
  HTMLDialogElement.prototype.showModal = function () { this.open = true }
  HTMLDialogElement.prototype.close = function () { this.open = false }
  vi.stubGlobal('congRead', { library: { trashPage, restoreBook, purgeBook } })
})
afterEach(() => vi.unstubAllGlobals())

it('翻页失败时保留已加载书目，重试使用同一个游标', async () => {
  trashPage.mockResolvedValueOnce(page([first], cursor)).mockRejectedValueOnce(new Error('private path'))
    .mockResolvedValueOnce(page([second]))
  const onBack = vi.fn()
  render(<TrashPage onBack={onBack} onRestored={vi.fn()} />)
  const back = screen.getByRole('button', { name: '返回书架' })
  expect(back).toHaveFocus()
  const more = await screen.findByRole('button', { name: '加载更多' })
  expect(screen.getByText('周山', { exact: false })).toBeVisible()
  expect(screen.getByText('山间来信').closest('li')?.querySelector('time')).toHaveAttribute('datetime', first.deletedAt)
  fireEvent.click(more)
  expect(await screen.findByRole('alert')).toHaveTextContent('无法读取回收站')
  expect(screen.queryByText('private path')).toBeNull()
  expect(screen.getByText('山间来信')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: '重试' }))
  expect(await screen.findByText('潮汐')).toBeVisible()
  expect(screen.getAllByRole('listitem')).toHaveLength(2)
  expect(trashPage.mock.calls.map(([request]) => request.cursor)).toEqual([null, cursor, cursor])
  expect(screen.queryByRole('button', { name: '加载更多' })).toBeNull()
  fireEvent.keyDown(screen.getByRole('heading', { name: '回收站' }), { key: 'Escape' })
  expect(onBack).toHaveBeenCalledOnce()
})

it('恢复传递删除时间，刷新两个列表期间阻止重复恢复并归还焦点', async () => {
  trashPage.mockResolvedValueOnce(page([first])).mockResolvedValueOnce(page([]))
  restoreBook.mockResolvedValue({ ok: true, value: { bookId: first.id, deletedAt: first.deletedAt } })
  let completeRefresh!: () => void
  const onRestored = vi.fn(() => new Promise<void>(resolve => { completeRefresh = resolve }))
  render(<TrashPage onBack={vi.fn()} onRestored={onRestored} />)

  const restore = await screen.findByRole('button', { name: '恢复《山间来信》' })
  restore.focus()
  fireEvent.click(restore)
  fireEvent.click(restore)
  expect(restoreBook).toHaveBeenCalledExactlyOnceWith({ bookId: first.id, deletedAt: first.deletedAt })
  await waitFor(() => expect(onRestored).toHaveBeenCalledOnce())
  expect(screen.queryByText('回收站为空')).toBeNull()
  expect(screen.getByRole('heading', { name: '回收站' })).toHaveFocus()
  await act(async () => completeRefresh())
  expect(screen.getByText('回收站为空')).toBeVisible()
  expect(screen.getByRole('status')).toHaveTextContent('已恢复《山间来信》')
  expect(trashPage.mock.calls.map(([request]) => request.cursor)).toEqual([null, null])
})

it('初次读取与恢复冲突可重试，刷新失败时只重试刷新', async () => {
  trashPage.mockResolvedValueOnce({ ok: false, error: { message: '读取失败' } })
    .mockResolvedValueOnce(page([first])).mockResolvedValueOnce(page([first]))
    .mockResolvedValueOnce(page([])).mockResolvedValueOnce(page([]))
  restoreBook.mockResolvedValueOnce({ ok: false, error: { message: '书架中已有内容相同的书籍，无法恢复。' } })
    .mockResolvedValueOnce({ ok: true, value: { bookId: first.id, deletedAt: first.deletedAt } })
  const onRestored = vi.fn().mockRejectedValueOnce(new Error('refresh failure')).mockResolvedValueOnce(undefined)
  render(<TrashPage onBack={vi.fn()} onRestored={onRestored} />)

  expect(await screen.findByRole('alert')).toHaveTextContent('读取失败')
  fireEvent.click(screen.getByRole('button', { name: '重试' }))
  fireEvent.click(await screen.findByRole('button', { name: '恢复《山间来信》' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('书架中已有内容相同的书籍')
  expect(onRestored).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: '重试' }))
  const restore = screen.getByRole('button', { name: '恢复《山间来信》' })
  await waitFor(() => expect(restore).toHaveAttribute('aria-disabled', 'false'))
  fireEvent.click(restore)
  expect(await screen.findByRole('alert')).toHaveTextContent('书籍已恢复，刷新失败')
  expect(screen.queryByRole('button', { name: '恢复《山间来信》' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '重试' }))
  expect(await screen.findByText('回收站为空')).toBeVisible()
  expect(restoreBook).toHaveBeenCalledTimes(2)
  expect(onRestored).toHaveBeenCalledTimes(2)
})

it('彻底删除前弹出二次确认并说明不删除原文件，取消不执行且归还焦点，确认失败可重试并成功后刷新', async () => {
  trashPage.mockResolvedValueOnce(page([first])).mockResolvedValueOnce(page([]))
  purgeBook
    .mockResolvedValueOnce({ ok: false, error: { message: '磁盘繁忙，请重试。' } })
    .mockResolvedValueOnce({ ok: true, value: { bookId: first.id, deletedAt: first.deletedAt } })
  const onBack = vi.fn()
  render(<TrashPage onBack={onBack} onRestored={vi.fn()} />)

  const purgeButton = await screen.findByRole('button', { name: '彻底删除《山间来信》' })
  purgeButton.focus()
  fireEvent.click(purgeButton)

  const dialog = screen.getByRole('dialog')
  expect(dialog).toHaveTextContent('彻底删除《山间来信》？')
  expect(dialog).toHaveTextContent('不会删除你的原始文件')
  expect(purgeBook).not.toHaveBeenCalled()

  // Escape 关闭确认框而不触发返回书架，焦点归还至彻底删除按钮
  fireEvent.keyDown(dialog, { key: 'Escape' })
  fireEvent(dialog, new Event('cancel', { cancelable: true }))
  expect(onBack).not.toHaveBeenCalled()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(purgeButton).toHaveFocus()
  expect(purgeBook).not.toHaveBeenCalled()

  // 点击取消按钮同样不调用彻底删除
  fireEvent.click(purgeButton)
  fireEvent.click(screen.getByRole('button', { name: '取消' }))
  expect(purgeBook).not.toHaveBeenCalled()
  expect(purgeButton).toHaveFocus()

  // 确认提交失败时保留确认框与书目并允许重试，重试成功后刷新空态并归还焦点至标题
  fireEvent.click(purgeButton)
  fireEvent.click(screen.getByRole('button', { name: '确认彻底删除' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('磁盘繁忙，请重试。')
  expect(screen.getByText('山间来信')).toBeVisible()

  fireEvent.click(screen.getByRole('button', { name: '确认彻底删除' }))
  expect(await screen.findByText('回收站为空')).toBeVisible()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByRole('heading', { name: '回收站' })).toHaveFocus()
  expect(screen.getByRole('status')).toHaveTextContent('已彻底删除《山间来信》，你的原始文件不受影响。')
  expect(purgeBook).toHaveBeenLastCalledWith({ bookId: first.id, deletedAt: first.deletedAt, confirmed: true })
})
