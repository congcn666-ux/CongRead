import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { AnnotationPanel } from '../../src/renderer/features/annotations/AnnotationPanel'
import { createTxtLocator } from '../../src/shared/locator'
import type { AnnotationRecord } from '../../src/shared/ipc/contracts'

const item: AnnotationRecord = {
  id: 'mark', bookId: 'book', kind: 'note', start: createTxtLocator(1, 4), end: createTxtLocator(3, 4),
  quote: '原文', note: '想法', createdAt: '2026-12-17T00:00:00.000Z', updatedAt: '2026-12-17T00:00:00.000Z',
}
const props = () => ({ reload: vi.fn(), onClose: vi.fn(), offsetFor: () => 1, onNavigate: vi.fn() })
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

it('列表读取失败可重试，按需展示更多记录并跳转', () => {
  const handlers = props()
  const { rerender } = render(<AnnotationPanel {...handlers} page={{ items: [], error: '读取失败' }} />)
  fireEvent.click(screen.getByText('重试'))
  expect(handlers.reload).toHaveBeenCalledOnce()
  const items = Array.from({ length: 31 }, (_, n) => ({ ...item, id: String(n), note: '记录' + n }))
  rerender(<AnnotationPanel {...handlers} page={{ items }} />)
  expect(screen.queryByText('记录30')).toBeNull()
  fireEvent.click(screen.getByText('显示更多'))
  expect(screen.getByText('记录30')).toBeTruthy()
  fireEvent.click(screen.getAllByText('跳回原文')[30])
  expect(handlers.onNavigate).toHaveBeenCalledWith(1)
})

it('暂时保存失败时保留草稿，重试携带原版本；切换高亮将清空笔记', async () => {
  const handlers = props()
  const update = vi.fn().mockRejectedValueOnce(new Error()).mockResolvedValue({ ok: true, value: item })
  vi.stubGlobal('congRead', { annotations: { update } })
  HTMLDialogElement.prototype.showModal = function () { this.open = true }
  HTMLDialogElement.prototype.close = function () { this.open = false }
  render(<AnnotationPanel {...handlers} page={{ items: [item] }} />)
  fireEvent.click(screen.getByText('编辑'))
  fireEvent.change(screen.getByLabelText('笔记内容'), { target: { value: '草稿' } })
  fireEvent.click(screen.getByText('保存'))
  await screen.findByRole('alert')
  expect(screen.getByDisplayValue('草稿')).toBeTruthy()
  expect(handlers.reload).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText('保存'))
  await waitFor(() => expect(handlers.reload).toHaveBeenCalledOnce())
  expect(update).toHaveBeenLastCalledWith({ annotationId: item.id, bookId: item.bookId, kind: 'note',
    note: '草稿', expectedUpdatedAt: item.updatedAt })
  fireEvent.click(screen.getByText('编辑'))
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'highlight' } })
  expect(screen.getByText(/将移除笔记/)).toBeTruthy()
  fireEvent.click(screen.getByText('保存'))
  await waitFor(() => expect(handlers.reload).toHaveBeenCalledTimes(2))
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'highlight', note: null }))
})
