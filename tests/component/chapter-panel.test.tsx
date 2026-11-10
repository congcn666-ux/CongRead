import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChapterItem, ChapterPageResponse, ChapterStatusResponse } from '../../src/shared/chapters/contracts'
import type { CongReadApi } from '../../src/shared/ipc-contract'
import { ChapterPanel } from '../../src/renderer/features/chapters/ChapterPanel'

vi.mock('@tanstack/react-virtual', async (importOriginal) => {
  const original = await importOriginal<typeof import('@tanstack/react-virtual')>()
  return { ...original, useVirtualizer: (options: { count: number; rangeExtractor(range: { startIndex: number; endIndex: number; overscan: number; count: number }): number[] }) => ({
    getTotalSize: () => options.count * 44,
    scrollToIndex: vi.fn(),
    getVirtualItems: () => options.count ? options.rangeExtractor({ startIndex: 0, endIndex: Math.min(9, options.count - 1), overscan: 0, count: options.count })
      .map((index) => ({ index, start: index * 44 })) : [],
  }) }
})

const bookId = '11111111-1111-4111-8111-111111111111'
const chapter = (order: number): ChapterItem => ({ id: `chapter-${order}`, parentId: order ? 'chapter-0' : null,
  level: order ? 1 : 0, order, title: order ? `第${order}章 夜航` : '第一卷 夜航',
  start: { schemaVersion: 1, format: 'txt', offset: order * 20 }, end: { schemaVersion: 1, format: 'txt', offset: (order + 1) * 20 } })
const ready = (visibleCount = 131): ChapterStatusResponse => ({ ok: true, value: { schemaVersion: 1, bookId, task: null,
  facts: { state: 'ready', contentHash: 'a'.repeat(64), contentLength: 400_000, revision: 'rev', visibleCount } } })
const page = (start: number, count: number, nextCursor: string | null): ChapterPageResponse => ({ ok: true,
  value: { schemaVersion: 1, bookId, revision: 'rev', items: Array.from({ length: count }, (_, index) => chapter(start + index)), nextCursor } })
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((done) => { resolve = done }); return { promise, resolve } }
let status: ReturnType<typeof vi.fn>, pages: ReturnType<typeof vi.fn>
beforeEach(() => {
  status = vi.fn().mockResolvedValue(ready())
  pages = vi.fn().mockResolvedValueOnce(page(0, 128, 'next')).mockResolvedValue(page(128, 3, null))
  window.congRead = { chapters: { status, page: pages } } as unknown as CongReadApi
})

describe('层级目录面板', () => {
  it('只请求首批128项，按需继续分页，2万项也只挂载可见项', async () => {
    status.mockResolvedValue(ready(20_000))
    render(<ChapterPanel bookId={bookId} onClose={vi.fn()} onNavigate={vi.fn()} />)
    await screen.findByRole('button', { name: '第一卷 夜航' })
    expect(pages).toHaveBeenCalledTimes(1)
    expect(pages).toHaveBeenCalledWith({ schemaVersion: 1, bookId, revision: 'rev', cursor: null, pageSize: 128 })
    expect(screen.getAllByRole('listitem').length).toBeLessThanOrEqual(10)
    expect(screen.getAllByRole('button').length).toBeLessThan(32)
    await userEvent.click(screen.getByRole('button', { name: '加载更多章节' }))
    await waitFor(() => expect(pages).toHaveBeenCalledTimes(2))
    expect(pages.mock.calls[1][0]).toMatchObject({ cursor: 'next', pageSize: 128 })
    expect(screen.getAllByRole('listitem').length).toBeLessThanOrEqual(10)
    expect(screen.getAllByRole('button').length).toBeLessThan(32)
  })

  it('方向键/Home/End保证虚拟列表焦点可用，Enter和Space激活原生按钮，Escape关闭', async () => {
    const close = vi.fn(), navigate = vi.fn().mockResolvedValue(null)
    const user = userEvent.setup()
    render(<ChapterPanel bookId={bookId} onClose={close} onNavigate={navigate} />)
    const first = await screen.findByRole('button', { name: '第一卷 夜航' })
    expect(screen.getByRole('button', { name: '关闭目录' })).toHaveFocus()
    await user.tab(); expect(first).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('button', { name: '第1章 夜航' })).toHaveFocus()
    await user.keyboard('{End}')
    const last = await screen.findByRole('button', { name: '第127章 夜航' })
    expect(last).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(navigate).toHaveBeenCalledWith(chapter(127), 'rev', expect.any(Function))
    await user.keyboard('{Home} ')
    expect(navigate).toHaveBeenCalledWith(chapter(0), 'rev', expect.any(Function))
    await user.keyboard('{Escape}'); expect(close).toHaveBeenCalledOnce()
  })

  it('分页等待不重复发请求，失败保留旧条目且可重试原游标', async () => {
    const pending = deferred<ChapterPageResponse>()
    pages.mockReset().mockResolvedValueOnce(page(0, 128, 'next')).mockReturnValueOnce(pending.promise).mockResolvedValue(page(128, 3, null))
    render(<ChapterPanel bookId={bookId} onClose={vi.fn()} onNavigate={vi.fn()} />)
    const more = await screen.findByRole('button', { name: '加载更多章节' })
    fireEvent.click(more); fireEvent.click(more)
    expect(pages).toHaveBeenCalledTimes(2)
    await act(async () => pending.resolve({ ok: false, error: { code: 'STORAGE_FAILED', message: '目录读取失败' } }))
    expect(await screen.findByRole('alert')).toHaveTextContent('目录读取失败')
    expect(screen.getByRole('button', { name: '第一卷 夜航' })).toBeInTheDocument()
    fireEvent.click(more)
    await waitFor(() => expect(pages).toHaveBeenCalledTimes(3))
    expect(pages.mock.calls[2][0]).toMatchObject({ cursor: 'next' })
  })

  it('过期分页刷新目录，过期跳转刷新后不残留定位中', async () => {
    pages.mockReset().mockResolvedValueOnce(page(0, 128, 'next'))
      .mockResolvedValueOnce({ ok: false, error: { code: 'CONFLICT', message: '已更新' } })
      .mockResolvedValue(page(0, 4, null))
    const navigate = vi.fn().mockResolvedValue('conflict')
    render(<ChapterPanel bookId={bookId} onClose={vi.fn()} onNavigate={navigate} />)
    fireEvent.click(await screen.findByRole('button', { name: '加载更多章节' }))
    await waitFor(() => expect(status).toHaveBeenCalledTimes(2))
    const first = await screen.findByRole('button', { name: '第一卷 夜航' })
    first.focus(); fireEvent.click(first)
    await waitFor(() => expect(status).toHaveBeenCalledTimes(3))
    await waitFor(() => expect(screen.queryByText('正在定位章节…')).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: '关闭目录' })).toHaveFocus()
  })

  it('关闭与切书后迟到分页或跳转均失去所属会话', async () => {
    const pending = deferred<ChapterPageResponse>()
    pages.mockReset().mockReturnValueOnce(pending.promise).mockResolvedValue(page(0, 1, null))
    const { rerender, unmount } = render(<ChapterPanel bookId={bookId} onClose={vi.fn()} onNavigate={vi.fn()} />)
    await waitFor(() => expect(pages).toHaveBeenCalledTimes(1))
    rerender(<ChapterPanel bookId="second" onClose={vi.fn()} onNavigate={vi.fn()} />)
    await screen.findByRole('button', { name: '第一卷 夜航' })
    await act(async () => pending.resolve(page(90, 1, null)))
    expect(screen.queryByRole('button', { name: '第90章 夜航' })).not.toBeInTheDocument()
    unmount()
  })

  it.each(['empty', 'unsupported', 'unanalysed', 'failed'] as const)('明确显示 %s 反馈而不请求无效目录页', async (state) => {
    status.mockResolvedValue(state === 'empty' ? ready(0) : state === 'failed'
      ? { ok: false, error: { code: 'STORAGE_FAILED', message: '目录服务暂不可用' } }
      : { ok: true, value: { schemaVersion: 1, bookId, task: null, facts: state === 'unsupported'
        ? { state, reason: 'legacy' } : { state, contentHash: 'a'.repeat(64), contentLength: 400_000 } } })
    render(<ChapterPanel bookId={bookId} onClose={vi.fn()} onNavigate={vi.fn()} />)
    await waitFor(() => expect(screen.queryByText('正在加载目录…')).not.toBeInTheDocument())
    expect(screen.getByRole('navigation', { name: '书籍目录' })).toHaveTextContent(state === 'empty' ? '未识别到章节' : state === 'unsupported' ? '暂不支持目录' : state === 'failed' ? '目录服务暂不可用' : '目录尚未就绪')
    expect(pages).not.toHaveBeenCalled()
  })
})
