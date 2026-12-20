// @vitest-environment jsdom
import { createRef } from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PdfReaderView, type PdfReaderViewHandle } from '../../src/renderer/features/pdf/PdfReaderView'
import type { PdfDocumentLike, PdfPageLike } from '../../src/renderer/features/pdf/renderer'

afterEach(() => {
  cleanup()
})

function createMockPdfDoc(numPages: number, pageWidth = 400, pageHeight = 600) {
  const requestedPages: number[] = []
  const doc: PdfDocumentLike = {
    numPages,
    getPage: vi.fn(async (pageNumber: number): Promise<PdfPageLike> => {
      requestedPages.push(pageNumber)
      return {
        pageNumber,
        rotate: 0,
        getViewport: ({ scale }) => ({
          width: pageWidth * scale,
          height: pageHeight * scale,
          scale,
          rotation: 0,
        }),
        render: () => ({ promise: Promise.resolve(), cancel() {} }),
        cleanup: () => true,
      }
    }),
  }
  return { doc, requestedPages }
}

describe('F21-06 PdfReaderView 适合宽度、自定义缩放、单页/连续与页码跳转', () => {
  it('空文档呈现空态并禁用全部阅读控制', () => {
    render(<PdfReaderView document={null} />)
    expect(screen.getByText('暂无可显示的 PDF 页面。')).toBeInTheDocument()
    expect(screen.getByTestId('pdf-page-indicator')).toHaveTextContent('0 / 0 页')
    expect(screen.getByRole('button', { name: '单页' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '连续' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '适合宽度' })).toBeDisabled()
    expect(screen.getByLabelText('跳转页码')).toBeDisabled()
  })

  it('支持适合宽度自适应、自定义缩放、单页/连续切换、键盘翻页、页码跳转与错误提示', async () => {
    const { doc, requestedPages } = createMockPdfDoc(1000, 400, 600)
    const viewRef = createRef<PdfReaderViewHandle>()
    const pageChanges: number[] = []

    render(
      <PdfReaderView
        ref={viewRef}
        document={doc}
        defaultViewportWidth={832}
        defaultViewportHeight={700}
        onPageChange={page => pageChanges.push(page)}
      />,
    )

    // 适合宽度：(832 - 32) / 400 = 200%
    await waitFor(() => {
      expect(screen.getByLabelText('缩放比例')).toHaveValue('fit-width')
      expect(screen.getByRole('option', { name: '适合宽度（200%）' })).toBeInTheDocument()
      expect(screen.getByLabelText('第 1 页')).toHaveAttribute('data-render-status', 'rendered')
    })
    expect(screen.getByTestId('pdf-page-indicator')).toHaveTextContent('第 1 / 1000 页')
    expect(viewRef.current?.getEffectiveScale()).toBe(2)

    const user = userEvent.setup()

    // 自定义缩放：先选 150%，再点放大至 200%，再恢复适合宽度
    await user.selectOptions(screen.getByLabelText('缩放比例'), '1.5')
    await waitFor(() => {
      expect(viewRef.current?.getZoomMode()).toBe('custom')
      expect(viewRef.current?.getEffectiveScale()).toBe(1.5)
      expect(screen.getByLabelText('第 1 页')).toHaveStyle({ width: '600px', height: '900px' })
    })

    await user.click(screen.getByRole('button', { name: '放大' }))
    await waitFor(() => {
      expect(viewRef.current?.getEffectiveScale()).toBe(2)
    })

    await user.click(screen.getByRole('button', { name: '缩小' }))
    await waitFor(() => {
      expect(viewRef.current?.getEffectiveScale()).toBe(1.5)
    })

    await user.click(screen.getByRole('button', { name: '适合宽度' }))
    await waitFor(() => {
      expect(viewRef.current?.getZoomMode()).toBe('fit-width')
      expect(viewRef.current?.getEffectiveScale()).toBe(2)
    })

    // 页码输入框非法输入给出错误反馈，失焦后恢复当前页
    const pageInput = screen.getByLabelText('跳转页码')
    await user.clear(pageInput)
    await user.type(pageInput, '1001{Enter}')
    expect(screen.getByRole('alert')).toHaveTextContent('请输入 1 到 1000 之间的页码。')
    expect(screen.getByTestId('pdf-page-indicator')).toHaveTextContent('第 1 / 1000 页')

    // 页码输入框有效跳转到第 500 页（千页文档仍按需只加载邻近页）
    await user.clear(pageInput)
    await user.type(pageInput, '500{Enter}')
    await waitFor(() => {
      expect(screen.getByTestId('pdf-page-indicator')).toHaveTextContent('第 500 / 1000 页')
      expect(screen.getByLabelText('第 500 页')).toHaveAttribute('data-render-status', 'rendered')
    })
    expect(screen.queryByLabelText('第 1 页')).not.toBeInTheDocument()
    expect(new Set(requestedPages).size).toBeLessThan(15)

    // 切换到单页模式，仅渲染当前 1 页并支持按钮与键盘翻页
    await user.click(screen.getByRole('button', { name: '单页' }))
    await waitFor(() => {
      expect(viewRef.current?.getDisplayMode()).toBe('single')
      expect(screen.getByLabelText('第 500 页')).toBeInTheDocument()
      expect(screen.queryByLabelText('第 499 页')).not.toBeInTheDocument()
      expect(screen.queryByLabelText('第 501 页')).not.toBeInTheDocument()
    })

    await user.click(screen.getByRole('button', { name: '下一页' }))
    await waitFor(() => {
      expect(screen.getByTestId('pdf-page-indicator')).toHaveTextContent('第 501 / 1000 页')
    })

    // 在容器上按 ArrowLeft 返回第 500 页；在页码输入框聚焦时不触发翻页快捷键
    const scroller = screen.getByRole('region', { name: 'PDF 页面视图' })
    fireEvent.keyDown(scroller, { key: 'ArrowLeft' })
    await waitFor(() => {
      expect(screen.getByTestId('pdf-page-indicator')).toHaveTextContent('第 500 / 1000 页')
    })

    pageInput.focus()
    fireEvent.keyDown(pageInput, { key: 'ArrowRight' })
    expect(screen.getByTestId('pdf-page-indicator')).toHaveTextContent('第 500 / 1000 页')

    // 切换回连续模式，保持当前第 500 页，并可通过滚动实时更新当前页反馈
    await user.click(screen.getByRole('button', { name: '连续' }))
    await waitFor(() => {
      expect(viewRef.current?.getDisplayMode()).toBe('continuous')
      expect(screen.getByTestId('pdf-page-indicator')).toHaveTextContent('第 500 / 1000 页')
    })

    // 连续滚动到顶部第 1 页区域
    fireEvent.scroll(scroller, { target: { scrollTop: 0 } })
    await waitFor(() => {
      expect(screen.getByTestId('pdf-page-indicator')).toHaveTextContent('第 1 / 1000 页')
    })
    expect(pageChanges).toContain(499)
    expect(pageChanges).toContain(500)
  })

  it('默认连续模式在阅读面获得焦点后可用键盘翻页', async () => {
    const { doc } = createMockPdfDoc(3, 400, 600)
    const viewRef = createRef<PdfReaderViewHandle>()
    render(
      <PdfReaderView
        ref={viewRef}
        document={doc}
        defaultViewportWidth={832}
        defaultViewportHeight={700}
      />,
    )
    await waitFor(() => {
      expect(screen.getByTestId('pdf-page-indicator')).toHaveTextContent('第 1 / 3 页')
    })
    expect(viewRef.current?.getDisplayMode()).toBe('continuous')
    const reader = screen.getByRole('region', { name: 'PDF 阅读' })
    reader.focus()
    fireEvent.keyDown(reader, { key: 'PageDown' })
    await waitFor(() => {
      expect(screen.getByTestId('pdf-page-indicator')).toHaveTextContent('第 2 / 3 页')
    })
    fireEvent.keyDown(reader, { key: 'ArrowRight' })
    await waitFor(() => {
      expect(screen.getByTestId('pdf-page-indicator')).toHaveTextContent('第 3 / 3 页')
    })
  })

  it('Q22-04 初始页码越界或文字页摘录失配时触发 onResumeMismatch 且不覆写原记录', async () => {
    const onLocatorChange = vi.fn()
    const onResumeMismatch = vi.fn()
    const { doc } = createMockPdfDoc(3, 400, 600)
    render(
      <PdfReaderView
        document={doc}
        initialLocator={{
          schemaVersion: 1,
          format: 'pdf',
          pageIndex: 8,
          y: 0.4,
          quote: { exact: '旧版第 9 页摘录' },
        }}
        defaultViewportWidth={832}
        defaultViewportHeight={700}
        onLocatorChange={onLocatorChange}
        onResumeMismatch={onResumeMismatch}
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId('pdf-page-indicator')).toHaveTextContent('第 1 / 3 页')
      expect(onResumeMismatch).toHaveBeenCalledWith(expect.objectContaining({
        reason: 'page-out-of-range',
        pageCount: 3,
      }))
    })
    expect(onLocatorChange).not.toHaveBeenCalled()
  })

  it('Q22-04 文本型 PDF 当前页文字与已保存摘录不匹配时触发 quote-mismatch 且不覆盖原记录', async () => {
    const onLocatorChange = vi.fn()
    const onResumeMismatch = vi.fn()
    const doc: PdfDocumentLike = {
      numPages: 3,
      getPage: vi.fn(async (pageNumber: number): Promise<PdfPageLike> => ({
        pageNumber,
        rotate: 0,
        getViewport: ({ scale }) => ({
          width: 400 * scale,
          height: 600 * scale,
          scale,
          rotation: 0,
        }),
        getTextContent: async () => ({
          items: [{ str: `Actual Page ${pageNumber} Content`, transform: [12, 0, 0, 12, 10, 500], width: 120, height: 12 }],
        }),
        render: () => ({ promise: Promise.resolve(), cancel() {} }),
        cleanup: () => true,
      })),
    }

    render(
      <PdfReaderView
        document={doc}
        initialLocator={{
          schemaVersion: 1,
          format: 'pdf',
          pageIndex: 1,
          y: 0.25,
          quote: { exact: '完全不存在的旧版摘录' },
        }}
        defaultViewportWidth={832}
        defaultViewportHeight={700}
        onLocatorChange={onLocatorChange}
        onResumeMismatch={onResumeMismatch}
      />,
    )

    await waitFor(() => {
      expect(onResumeMismatch).toHaveBeenCalledWith(expect.objectContaining({
        reason: 'quote-mismatch',
        pageCount: 3,
      }))
    })
    expect(onLocatorChange).not.toHaveBeenCalled()
  })
})
