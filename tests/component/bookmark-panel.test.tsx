import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { CongReadApi } from '../../src/shared/ipc-contract'
import type { AnnotationRecord } from '../../src/shared/ipc/contracts'
import { BookmarkPanel } from '../../src/renderer/features/bookmarks/BookmarkPanel'

const item: AnnotationRecord = {
  id: 'first', bookId: 'book', kind: 'bookmark',
  start: { schemaVersion: 1, format: 'txt', offset: 13 }, end: null, note: null,
  quote: '远处的灯塔', chapterId: null, chapterTitle: '第一章', createdAt: '2026-12-07T00:00:00.000Z', updatedAt: '2026-12-07T00:00:00.000Z',
}
const obsolete = { ...item, id: 'obsolete', quote: '旧位置', orphaned: true }
const setup = () => {
  const list = vi.fn<CongReadApi['annotations']['list']>()
  const deleteBookmark = vi.fn<CongReadApi['annotations']['deleteBookmark']>()
  vi.stubGlobal('congRead', { annotations: { list, deleteBookmark } })
  const onNavigate = vi.fn(), onClose = vi.fn()
  const props = {
    bookId: item.bookId, refresh: 0, onNavigate, onClose,
    offsetFor: (bookmark: AnnotationRecord) => bookmark.orphaned ? null : 13,
  }
  return { list, deleteBookmark, props, onNavigate, onClose }
}
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

it('读取失败后重试并续页，书签可跳转，失效项仍可删除', async () => {
  const { list, deleteBookmark, props, onNavigate, onClose } = setup()
  list.mockResolvedValueOnce({ ok: false, error: { code: 'STORAGE_FAILED', message: '读取失败' } })
    .mockResolvedValueOnce({ ok: true, value: { items: [item], nextCursor: 'next' } })
    .mockResolvedValueOnce({ ok: true, value: { items: [obsolete], nextCursor: null } })
  deleteBookmark.mockResolvedValueOnce({ ok: false, error: { code: 'STORAGE_FAILED', message: '暂不可删除' } })
    .mockResolvedValueOnce({ ok: true, value: { deleted: true } })
  render(<BookmarkPanel {...props} />)
  const panel = screen.getByRole('region', { name: '书签列表' })
  const close = within(panel).getByRole('button', { name: '关闭书签' })
  expect(close).toHaveFocus()
  fireEvent.click(await within(panel).findByRole('button', { name: '重试' }))
  fireEvent.click(await within(panel).findByRole('button', { name: '跳转到书签：远处的灯塔' }))
  expect(onNavigate).toHaveBeenCalledWith(13)
  fireEvent.click(within(panel).getByRole('button', { name: '加载更多书签' }))
  expect(list).toHaveBeenLastCalledWith({ bookId: 'book', pageSize: 20, cursor: 'next' })
  expect(await within(panel).findByRole('button', { name: '跳转到书签：旧位置' })).toBeDisabled()
  expect(within(panel).getByText('此书签无法定位。')).toBeVisible()
  fireEvent.click(within(panel).getByRole('button', { name: '删除书签：旧位置' }))
  expect(await within(panel).findByText('无法删除书签。')).toBeVisible()
  fireEvent.click(within(panel).getByRole('button', { name: '重试' }))
  expect(await within(panel).findByText('书签已移除。')).toBeVisible()
  expect(deleteBookmark).toHaveBeenLastCalledWith({ bookId: 'book', annotationId: 'obsolete' })
  expect(within(panel).getAllByRole('listitem')).toHaveLength(1)
  fireEvent.keyDown(close, { key: 'Escape' })
  expect(onClose).toHaveBeenCalledOnce()
})
