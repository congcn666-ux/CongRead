import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { AnnotationPanel } from '../../src/renderer/features/annotations/AnnotationPanel'
import { markOffset } from '../../src/renderer/features/annotations/useReaderMarks'
import type { BookContent } from '../../src/shared/models'
import { createTxtLocator } from '../../src/shared/locator'
import type { AnnotationRecord, SearchStatusRequest } from '../../src/shared/ipc/contracts'
import type { TaskSnapshot } from '../../src/shared/domain'
import type { SearchIndexStatus } from '../../src/shared/search'

const item: AnnotationRecord = {
  id: 'mark', bookId: 'book', kind: 'note', start: createTxtLocator(1, 4), end: createTxtLocator(3, 4),
  quote: '原文', note: '想法', createdAt: '2026-12-17T00:00:00.000Z', updatedAt: '2026-12-17T00:00:00.000Z',
}
const props = () => ({ reload: vi.fn(), onClose: vi.fn(), offsetFor: () => 1, onNavigate: vi.fn() })
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

it('无上下文的旧定位也要核对原文，孤立摘录不因相同文字出现而恢复跳转', () => {
  const content = { book: { id: item.bookId }, text: '甲原文乙' } as BookContent
  expect(markOffset(content, item)).toBe(1)
  expect(markOffset({ ...content, text: '甲错位乙' }, item)).toBeNull()
  expect(markOffset({ ...content, text: '甲原' }, item)).toBeNull()
  const orphan = { ...item, orphaned: true, chapterTitle: '第一章 雾中渡口' }
  const handlers = props()
  render(<AnnotationPanel {...handlers} book={{ id: item.bookId, contentHash: 'h', title: '江岸手记' }}
    page={{ items: [orphan] }} offsetFor={record => markOffset(content, record)} />)
  expect(screen.getByText(/原文位置可能已变化/)).toBeTruthy()
  expect(screen.getByText(/出处：《江岸手记》 · 第一章 雾中渡口/)).toBeTruthy()
  expect(screen.getByText('原文')).toBeTruthy()
  expect(screen.getByText('想法')).toBeTruthy()
  fireEvent.click(screen.getByText('跳回原文'))
  expect(handlers.onNavigate).not.toHaveBeenCalled()
  expect(screen.getByText('编辑').hasAttribute('disabled')).toBe(false)
})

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

it('索引失败时仍显示批注，只在用户请求时重试并跟随索引状态', async () => {
  const book = { id: '11111111-1111-4111-8111-111111111111', contentHash: 'a'.repeat(64) }
  const failed: SearchIndexStatus = { schemaVersion: 1, bookId: book.id, contentHash: book.contentHash,
    state: 'failed', indexedContentHash: null, indexVersion: null, updatedAt: null, staleReason: null,
    taskId: null, errorCode: 'WORKER_FAILED' }
  let value = failed
  const status = vi.fn(async (_request: SearchStatusRequest) => ({ ok: true as const, value }))
  let resolveRetry!: (value: { ok: true; value: SearchIndexStatus }) => void
  let listener!: (snapshots: readonly TaskSnapshot[]) => void
  const unsubscribe = vi.fn()
  vi.stubGlobal('congRead', { search: { status }, tasks: { subscribe: (callback: typeof listener) => {
    listener = callback
    return unsubscribe
  } } })
  const { unmount } = render(<AnnotationPanel {...props()} book={book} page={{ items: [{ ...item, bookId: book.id }] }} />)
  const retry = await screen.findByRole('button', { name: '重试搜索索引' })
  expect(screen.getByText('想法')).toBeTruthy()
  expect(status).toHaveBeenLastCalledWith({ schemaVersion: 1, bookId: book.id })
  status.mockImplementationOnce(() => new Promise(done => { resolveRetry = done }))
  fireEvent.click(retry)
  expect(status).toHaveBeenLastCalledWith({ schemaVersion: 1, bookId: book.id, retry: true })
  expect(retry).toBeDisabled()
  value = { ...failed, state: 'indexing', taskId: 'index-1', errorCode: null }
  await act(async () => {
    listener([{ type: 'index', state: 'running', id: 'index-1' } as TaskSnapshot])
    resolveRetry({ ok: true, value: failed })
  })
  await screen.findByText('正在更新搜索索引…')
  expect(screen.queryByRole('button', { name: '重试搜索索引' })).toBeNull()
  value = { ...failed, state: 'ready', taskId: null, errorCode: null, indexedContentHash: book.contentHash,
    indexVersion: 1, updatedAt: item.updatedAt }
  act(() => listener([{ type: 'index', state: 'succeeded', id: 'index-1' } as TaskSnapshot]))
  await waitFor(() => expect(screen.queryByText('正在更新搜索索引…')).toBeNull())
  expect(screen.getByText('想法')).toBeTruthy()
  expect(status.mock.calls.filter(([request]) => request.retry)).toHaveLength(1)
  unmount()
  expect(unsubscribe).toHaveBeenCalledOnce()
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
