// @vitest-environment jsdom
import { createRef } from 'react'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PdfReaderView, type PdfReaderViewHandle } from '../../src/renderer/features/pdf/PdfReaderView'
import type { PdfDocumentLike, PdfPageLike } from '../../src/renderer/features/pdf/renderer'
import {
  buildPdfPageText,
  indexPdfDocumentText,
  readPdfTextSelection,
} from '../../src/renderer/features/pdf/text-layer'

afterEach(() => {
  window.getSelection()?.removeAllRanges()
  cleanup()
})

function createTextMockDoc(pages: ReadonlyArray<ReadonlyArray<{ str: string; x?: number; y?: number; hasEOL?: boolean }>>) {
  const cleaned: number[] = []
  const doc: PdfDocumentLike = {
    numPages: pages.length,
    getPage: vi.fn(async (pageNumber: number): Promise<PdfPageLike> => {
      const items = pages[pageNumber - 1] ?? []
      return {
        pageNumber,
        rotate: 0,
        getViewport: ({ scale }) => ({
          width: 400 * scale,
          height: 600 * scale,
          scale,
          rotation: 0,
          transform: [scale, 0, 0, -scale, 0, 600 * scale],
        }),
        render: () => ({ promise: Promise.resolve(), cancel() {} }),
        getTextContent: async () => ({
          items: items.map((item, idx) => ({
            str: item.str,
            transform: [14, 0, 0, 14, item.x ?? 40, item.y ?? (540 - idx * 24)],
            width: Math.max(10, item.str.length * 8),
            height: 14,
            hasEOL: item.hasEOL ?? true,
          })),
        }),
        cleanup: () => {
          cleaned.push(pageNumber)
          return true
        },
      }
    }),
  }
  return { doc, cleaned }
}

describe('F21-07 逐页文本提取、坐标投影与扫描型判定', () => {
  it('过滤标记项、清理控制字符并按 2D 变换投影文字层坐标与归一化位置', () => {
    const extracted = buildPdfPageText(
      0,
      {
        items: [
          { type: 'beginMarkedContent' },
          { str: 'CongRead\u0000 PDF', transform: [16, 0, 0, 16, 20, 70], width: 100, height: 16, hasEOL: true },
          { str: '第二行文本', transform: [16, 0, 0, 16, 20, 40], width: 80, height: 16, hasEOL: false },
          { type: 'endMarkedContent' },
        ],
      },
      { width: 360, height: 200, scale: 2, rotation: 0, transform: [2, 0, 0, -2, 0, 200] },
    )

    expect(extracted.hasText).toBe(true)
    expect(extracted.text).toBe('CongRead PDF\n第二行文本')
    expect(extracted.runs).toHaveLength(2)
    expect(extracted.runs[0]).toMatchObject({
      index: 0,
      text: 'CongRead PDF',
      startOffset: 0,
      endOffset: 12,
      left: 40,
      fontSize: 32,
      angleDeg: 0,
      width: 200,
    })
    expect(extracted.runs[0]!.normX).toBeGreaterThanOrEqual(0)
    expect(extracted.runs[0]!.normX).toBeLessThanOrEqual(1)
    expect(extracted.runs[0]!.normY).toBeGreaterThanOrEqual(0)
    expect(extracted.runs[0]!.normY).toBeLessThanOrEqual(1)

    // 仅含空白的页面不计为文字层
    const blank = buildPdfPageText(
      1,
      { items: [{ str: '   \t ', transform: [12, 0, 0, 12, 0, 0], width: 10, height: 12 }] },
      { width: 180, height: 100, scale: 1, rotation: 0 },
    )
    expect(blank.hasText).toBe(false)
    expect(blank.characterCount).toBe(0)
  })

  it.each(['error', 'cancel', 'preserved', 'disabled'] as const)('末页提取中断时尊重页面所有权并停止上报 %s', async mode => {
    const { doc, cleaned } = createTextMockDoc([[]])
    const page = await doc.getPage(1)
    const controller = new AbortController()
    const progress = vi.fn()
    vi.mocked(doc.getPage).mockResolvedValue(page)
    vi.spyOn(page, 'getTextContent').mockImplementation(async () => {
      if (mode !== 'cancel') throw { name: 'FormatError' }
      controller.abort()
      return { items: [] }
    })
    await expect(indexPdfDocumentText(doc, {
      signal: controller.signal, onProgress: progress,
      preservePages: mode === 'preserved' ? new Set([0]) : undefined,
      cleanupEachPage: mode !== 'disabled',
    })).rejects.toMatchObject({ code: mode === 'cancel' ? 'CANCELLED' : 'INVALID_CONTENT' })
    expect(cleaned).toEqual(mode === 'error' || mode === 'cancel' ? [1] : [])
    expect(progress).not.toHaveBeenCalled()
  })

  it('逐页索引文本并释放单页资源，全无文字层时标记扫描型且不提供 OCR，支持取消', async () => {
    const progress: Array<[number, number]> = []
    const textDoc = createTextMockDoc([
      [],
      [{ str: '海港灯塔' }],
      [{ str: '归航日志' }],
    ])
    const indexed = await indexPdfDocumentText(textDoc.doc, {
      onProgress: (done, total) => progress.push([done, total]),
    })
    expect(indexed).toEqual({
      pageCount: 3,
      textPageCount: 2,
      totalCharacters: 8,
      isScanned: false,
      ocrSupported: false,
      pages: [
        { pageIndex: 0, text: '', hasText: false, locator: { schemaVersion: 1, format: 'pdf', pageIndex: 0 } },
        { pageIndex: 1, text: '海港灯塔', hasText: true, locator: { schemaVersion: 1, format: 'pdf', pageIndex: 1 } },
        { pageIndex: 2, text: '归航日志', hasText: true, locator: { schemaVersion: 1, format: 'pdf', pageIndex: 2 } },
      ],
    })
    expect(progress).toEqual([[1, 3], [2, 3], [3, 3]])
    expect(textDoc.cleaned).toEqual([1, 2, 3])

    const scannedDoc = createTextMockDoc([[], [{ str: '   ' }]])
    const scannedIndex = await indexPdfDocumentText(scannedDoc.doc)
    expect(scannedIndex.isScanned).toBe(true)
    expect(scannedIndex.ocrSupported).toBe(false)
    expect(scannedIndex.textPageCount).toBe(0)
    expect(scannedIndex.totalCharacters).toBe(0)

    const controller = new AbortController()
    controller.abort()
    await expect(indexPdfDocumentText(textDoc.doc, { signal: controller.signal }))
      .rejects.toMatchObject({ name: 'PdfError', code: 'CANCELLED' })
  })
})

describe('F21-07 PdfReaderView 文字层选择/复制与扫描型降级', () => {
  it('文字型 PDF 渲染可选文字层，支持 DOM 选区读取与归一化定位', async () => {
    const { doc } = createTextMockDoc([
      [{ str: '第一句可复制文字' }, { str: '第二句摘录内容' }],
    ])
    const viewRef = createRef<PdfReaderViewHandle>()
    render(<PdfReaderView ref={viewRef} document={doc} defaultViewportWidth={432} defaultViewportHeight={640} />)

    const firstRun = await screen.findByText('第一句可复制文字')
    const secondRun = screen.getByText('第二句摘录内容')
    expect(screen.queryByTestId('pdf-scanned-notice')).not.toBeInTheDocument()

    const range = document.createRange()
    range.setStart(firstRun.firstChild!, 0)
    range.setEnd(secondRun.firstChild!, 4)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)

    const snapshot = viewRef.current?.getSelectedText()
    expect(snapshot).toMatchObject({
      pageIndex: 0,
      text: '第一句可复制文字第二句摘',
      startRunIndex: 0,
      endRunIndex: 1,
    })
    expect(snapshot!.normX).toBeGreaterThanOrEqual(0)
    expect(snapshot!.normX).toBeLessThanOrEqual(1)
    expect(snapshot!.normY).toBeGreaterThanOrEqual(0)
    expect(snapshot!.normY).toBeLessThanOrEqual(1)

    // 选区不在 PDF 文字层内时返回 null
    const external = document.createElement('p')
    external.textContent = '外部文本'
    document.body.appendChild(external)
    const extRange = document.createRange()
    extRange.selectNodeContents(external)
    selection.removeAllRanges()
    selection.addRange(extRange)
    expect(readPdfTextSelection(selection, screen.getByRole('region', { name: 'PDF 页面视图' }))).toBeNull()
    external.remove()
  })

  it('扫描型 PDF 明确展示无文字层且不提供 OCR 的降级提示', async () => {
    const { doc } = createTextMockDoc([[]])
    render(<PdfReaderView document={doc} defaultViewportWidth={432} defaultViewportHeight={640} />)

    const notice = await screen.findByTestId('pdf-scanned-notice')
    expect(notice).toHaveTextContent('扫描型 PDF：不包含可选择或可搜索的文字层（不提供 OCR）。')
    await waitFor(() => {
      expect(screen.getByLabelText('第 1 页')).toHaveAttribute('data-has-text', 'false')
    })
  })
})
