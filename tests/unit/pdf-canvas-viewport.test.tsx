// @vitest-environment jsdom
import { StrictMode } from 'react'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PdfCanvasViewport } from '../../src/renderer/features/pdf/PdfCanvasViewport'
import type { PdfDocumentLike, PdfPageLike, PdfPageRenderController } from '../../src/renderer/features/pdf/renderer'

afterEach(() => {
  cleanup()
})

describe('F21-04 PdfCanvasViewport 按需画布渲染组件', () => {
  it('空文档与空视口呈现可访问空态', () => {
    const { rerender } = render(<PdfCanvasViewport document={null} scale={1} visiblePages={[0]} />)
    expect(screen.getByRole('status')).toHaveTextContent('暂无可显示的 PDF 页面。')

    const emptyDoc: PdfDocumentLike = { numPages: 10, getPage: vi.fn() }
    rerender(<PdfCanvasViewport document={emptyDoc} scale={1} visiblePages={[]} />)
    expect(screen.getByRole('status')).toHaveTextContent('当前视口没有可显示的页面。')
    expect(emptyDoc.getPage).not.toHaveBeenCalled()
  })

  it('在 StrictMode 下仅挂载可见页附近画布，支持缩放重绘取消与单页失败键盘重试', async () => {
    let shouldFailPage500 = true
    const requested: number[] = []
    const cancelledScales: number[] = []
    const pendingByScale = new Map<number, Array<() => void>>()

    const doc: PdfDocumentLike = {
      numPages: 1000,
      getPage: vi.fn(async (pageNumber: number): Promise<PdfPageLike> => {
        requested.push(pageNumber)
        return {
          pageNumber,
          rotate: 0,
          getViewport: ({ scale }) => ({ width: 180 * scale, height: 100 * scale, scale, rotation: 0 }),
          render: ({ viewport }) => {
            if (pageNumber === 500 && shouldFailPage500) {
              shouldFailPage500 = false
              return {
                promise: Promise.reject(Object.assign(new Error('corrupt page'), { name: 'InvalidPDFException' })),
                cancel() {},
              }
            }
            if (viewport.scale === 1.5) {
              let rejectRender!: (err: unknown) => void
              let resolveRender!: () => void
              const promise = new Promise<void>((res, rej) => {
                resolveRender = res
                rejectRender = rej
              })
              pendingByScale.set(1.5, [...(pendingByScale.get(1.5) ?? []), resolveRender])
              return {
                promise,
                cancel() {
                  cancelledScales.push(viewport.scale)
                  rejectRender(Object.assign(new Error('cancelled'), { name: 'RenderingCancelledException' }))
                },
              }
            }
            return { promise: Promise.resolve(), cancel() {} }
          },
        }
      }),
    }

    const controllerRef: { current: PdfPageRenderController | null } = { current: null }
    const { rerender } = render(
      <StrictMode>
        <PdfCanvasViewport
          document={doc}
          scale={1}
          visiblePages={[499]}
          overscan={1}
          devicePixelRatio={1}
          onControllerReady={ctrl => { controllerRef.current = ctrl }}
        />
      </StrictMode>,
    )

    // 只挂载 498, 499, 500 三页，不渲染其余 997 页
    expect(screen.getByLabelText('第 499 页')).toBeInTheDocument()
    expect(screen.getByLabelText('第 500 页')).toBeInTheDocument()
    expect(screen.getByLabelText('第 501 页')).toBeInTheDocument()
    expect(screen.queryByLabelText('第 1 页')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('第 1000 页')).not.toBeInTheDocument()

    // 第 500 页首次失败并展示可键盘操作的重试按钮，邻近页正常完成
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('PDF 文件头无效、内容损坏或没有可用页面。')
    const retryButton = screen.getByRole('button', { name: '重试第 500 页' })
    retryButton.focus()
    expect(retryButton).toHaveFocus()

    const user = userEvent.setup()
    await user.keyboard('{Enter}')
    await waitFor(() => {
      expect(screen.getByLabelText('第 500 页')).toHaveAttribute('data-render-status', 'rendered')
      expect(screen.getByLabelText('第 499 页')).toHaveAttribute('data-render-status', 'rendered')
      expect(screen.getByLabelText('第 501 页')).toHaveAttribute('data-render-status', 'rendered')
    })

    expect(new Set(requested)).toEqual(new Set([499, 500, 501]))

    // 切换到挂起的 1.5 倍缩放后再切到 2 倍缩放，确认 1.5 倍任务被取消并最终以 2 倍渲染完成
    rerender(
      <StrictMode>
        <PdfCanvasViewport
          document={doc}
          scale={1.5}
          visiblePages={[499]}
          overscan={1}
          devicePixelRatio={1}
          onControllerReady={ctrl => { controllerRef.current = ctrl }}
        />
      </StrictMode>,
    )
    await waitFor(() => {
      expect(pendingByScale.get(1.5)?.length ?? 0).toBeGreaterThan(0)
    })

    rerender(
      <StrictMode>
        <PdfCanvasViewport
          document={doc}
          scale={2}
          visiblePages={[499]}
          overscan={1}
          devicePixelRatio={1}
          onControllerReady={ctrl => { controllerRef.current = ctrl }}
        />
      </StrictMode>,
    )

    await waitFor(() => {
      expect(screen.getByLabelText('第 500 页')).toHaveAttribute('data-render-status', 'rendered')
      expect(screen.getByLabelText('第 500 页')).toHaveStyle({ width: '360px', height: '200px' })
    })
    expect(cancelledScales.length).toBeGreaterThan(0)
    expect(controllerRef.current?.getStats().cancelledCount).toBeGreaterThan(0)
  })
})
