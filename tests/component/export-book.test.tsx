import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ExportBook } from '../../src/renderer/features/annotations/ExportBook'

afterEach(() => vi.unstubAllGlobals())

it('导出期间锁定格式和按钮，取消后可换成 TXT 再保存，渲染端只传书和格式', async () => {
  let cancel!: () => void
  const exportBook = vi.fn().mockReturnValueOnce(new Promise(resolve => {
    cancel = () => resolve({ ok: true, value: { state: 'cancelled' } })
  })).mockResolvedValue({ ok: true, value: { state: 'saved' } })
  vi.stubGlobal('congRead', { annotations: { exportBook } })
  render(<ExportBook bookId="book" />)
  const button = screen.getByRole('button')
  const select = screen.getByLabelText('导出格式')
  fireEvent.click(button)
  expect(button.hasAttribute('disabled')).toBe(true)
  expect(select.hasAttribute('disabled')).toBe(true)
  expect(screen.getByText('正在导出…')).toBeTruthy()
  fireEvent.click(button)
  expect(exportBook).toHaveBeenCalledTimes(1)
  expect(exportBook).toHaveBeenCalledWith({ bookId: 'book', format: 'md' })
  cancel()
  await screen.findByText('已取消导出。')
  fireEvent.change(select, { target: { value: 'txt' } })
  fireEvent.click(button)
  await screen.findByText('已导出 TXT。')
  expect(exportBook).toHaveBeenLastCalledWith({ bookId: 'book', format: 'txt' })
})

it('显示安全的失败提示，底层异常不暴露路径，原按钮可重试', async () => {
  const exportBook = vi.fn().mockRejectedValueOnce(new Error('private/path'))
    .mockResolvedValueOnce({ ok: false, error: { message: '请选择其他位置。' } })
    .mockResolvedValue({ ok: true, value: { state: 'saved' } })
  vi.stubGlobal('congRead', { annotations: { exportBook } })
  render(<ExportBook bookId="book" />)
  const button = screen.getByRole('button')
  fireEvent.click(button)
  expect((await screen.findByRole('alert')).textContent).toBe('导出失败，请重试。')
  fireEvent.click(button)
  await screen.findByText('请选择其他位置。')
  fireEvent.click(button)
  await screen.findByText('已导出 Markdown。')
  expect(screen.queryByRole('alert')).toBeNull()
})
