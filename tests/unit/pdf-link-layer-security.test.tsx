import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PdfLinkLayer } from '../../src/renderer/features/pdf/PdfLinkLayer'

afterEach(() => cleanup())

describe('Q07-02 PdfLinkLayer 严格过滤外链、脚本、附件与越界目标', () => {
  it('仅渲染合法书内页码按钮，拦截 URI、unsafeUrl、action/actions、file/attachment、混合目标及 512 上限外注释', async () => {
    const onNavigate = vi.fn()
    const viewport = { width: 200, height: 400, scale: 1, rotation: 0, transform: [1, 0, 0, -1, 0, 400] as const }
    const hostileAnnotations: unknown[] = [
      { subtype: 'Link', rect: [10, 10, 80, 40], url: 'https://evil.example' },
      { subtype: 'Link', rect: [10, 10, 80, 40], dest: [1], url: 'https://evil.example/mixed' },
      { subtype: 'Link', rect: [10, 10, 80, 40], dest: [1], unsafeUrl: 'javascript:alert(1)' },
      { subtype: 'Link', rect: [10, 10, 80, 40], dest: [1], action: 'JavaScript' },
      { subtype: 'Link', rect: [10, 10, 80, 40], dest: [1], actions: { E: ['alert(1)'] } },
      { subtype: 'Link', rect: [10, 10, 80, 40], dest: [1], file: { filename: 'C:/Windows/win.ini' } },
      { subtype: 'Link', rect: [10, 10, 80, 40], dest: [1], attachment: { filename: 'payload.exe' } },
      { subtype: 'Link', rect: [10, 10, 80, 40], dest: [999] },
      { subtype: 'Link', rect: [10, 10, 80, 40], dest: [2] },
    ]
    const filler = Array.from({ length: 510 }, () => ({ subtype: 'Text', rect: [1, 1, 2, 2] }))
    const beyondCap = { subtype: 'Link', rect: [10, 50, 80, 90], dest: [3] }
    const annotations = [...hostileAnnotations, ...filler, beyondCap]

    const source = {
      numPages: 5,
      getDestination: vi.fn(async () => null),
      getPageIndex: vi.fn(async () => 0),
    }
    const controller = {
      loadPage: vi.fn(async () => ({
        getViewport: () => viewport,
        getAnnotations: async () => annotations,
      })),
    }

    render(
      <PdfLinkLayer
        source={source as never}
        controller={controller as never}
        pageIndex={0}
        onNavigate={onNavigate}
      />,
    )

    await waitFor(() => expect(screen.getAllByRole('button')).toHaveLength(1))
    const button = screen.getByRole('button', { name: '跳转到第 3 页' })
    fireEvent.click(button)
    expect(onNavigate).toHaveBeenCalledExactlyOnceWith(2)
  })
})
