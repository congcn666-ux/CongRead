import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { V1_IPC_CHANNELS, type AnnotationRecord } from '../../src/shared/ipc'
import { createPdfLocator } from '../../src/shared/locator'
import type { BookContent } from '../../src/shared/models'
import type { PdfOutlineItem } from '../../src/shared/pdf/inspection'
import {
  isPdfBookmarkRecord,
  isPdfMarkRecord,
  validateV1IpcRequest,
  validateV1IpcResponse,
} from '../../src/shared/validation'
import { capturePdfAnnotationSelection } from '../../src/renderer/features/annotations/selection'
import { PdfChapterPanel } from '../../src/renderer/features/pdf/PdfChapterPanel'
import { PdfReaderView } from '../../src/renderer/features/pdf/PdfReaderView'
import { PdfSearchPanel } from '../../src/renderer/features/pdf/PdfSearchPanel'
import { searchPdfDocumentText } from '../../src/renderer/features/pdf/search'
import type { PdfDocumentLike, PdfPageLike, PdfViewportLike } from '../../src/renderer/features/pdf/renderer'
import type { PdfDocumentTextIndex } from '../../src/renderer/features/pdf/text-layer'

afterEach(() => {
  cleanup()
  window.getSelection()?.removeAllRanges()
})

function createMockPdfDoc(pagesText: readonly string[]): PdfDocumentLike<PdfViewportLike> {
  return {
    numPages: pagesText.length,
    getPage: vi.fn(async (pageNumber: number): Promise<PdfPageLike<PdfViewportLike>> => {
      const text = pagesText[pageNumber - 1] ?? ''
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
        render: () => ({
          promise: Promise.resolve(),
          cancel: vi.fn(),
        }),
        getTextContent: async () => ({
          items: text
            ? [{ str: text, width: 120, height: 14, transform: [14, 0, 0, 14, 40, 520], hasEOL: true }]
            : [],
        }),
        cleanup: vi.fn(() => true),
      }
    }),
    cleanup: vi.fn().mockResolvedValue(undefined),
  }
}

describe('PDF 书签与批注 Shared IPC 校验', () => {
  const bookId = 'af59a7fb-ff39-4ec1-aa2e-6b38a764dc90'
  const contentHash = 'a'.repeat(64)
  const createdAt = '2026-12-18T10:00:00.000Z'
  const start = createPdfLocator(1, { x: 0.1, y: 0.2 }, { exact: 'Page 2 quote' })
  const end = createPdfLocator(1, { x: 0.6, y: 0.25 })

  it('校验 PDF 选区批注、页级批注和书签的请求与响应绑定', () => {
    const { create, list, listMarks } = V1_IPC_CHANNELS.annotations
    const markReq = {
      bookId,
      contentHash,
      kind: 'note' as const,
      start,
      end,
      quote: 'Page 2 quote',
      note: '页内选区笔记',
    }
    const pageOnlyReq = {
      bookId,
      contentHash,
      kind: 'highlight' as const,
      start: createPdfLocator(2),
      end: createPdfLocator(2),
      quote: 'Page 3 note',
      note: null,
    }
    const bookmarkReq = {
      bookId,
      contentHash,
      kind: 'bookmark' as const,
      start: createPdfLocator(1, { y: 0.35 }, { exact: 'Page 2' }),
      end: null,
      quote: 'Page 2',
      note: null,
    }

    expect(validateV1IpcRequest(create, markReq)).toBe(true)
    expect(validateV1IpcRequest(create, pageOnlyReq)).toBe(true)
    expect(validateV1IpcRequest(create, bookmarkReq)).toBe(true)

    // 拒绝倒置页码、空笔记、缺少 contentHash
    expect(validateV1IpcRequest(create, { ...markReq, end: createPdfLocator(0) })).toBe(false)
    expect(validateV1IpcRequest(create, { ...markReq, note: null })).toBe(false)
    expect(validateV1IpcRequest(create, { ...markReq, quote: '   ' })).toBe(false)
    expect(validateV1IpcRequest(create, { ...markReq, contentHash: undefined })).toBe(false)

    const markRecord: AnnotationRecord = {
      id: 'pdf-mark-1',
      bookId,
      kind: 'note',
      start,
      end,
      chapterId: null,
      chapterTitle: '第 2 页',
      quote: 'Page 2 quote',
      note: '页内选区笔记',
      createdAt,
      updatedAt: createdAt,
    }
    const bookmarkRecord: AnnotationRecord = {
      id: 'pdf-bm-1',
      bookId,
      kind: 'bookmark',
      start: bookmarkReq.start,
      end: null,
      chapterId: null,
      chapterTitle: '第 2 页',
      quote: 'Page 2',
      note: null,
      createdAt,
      updatedAt: createdAt,
    }

    expect(isPdfMarkRecord(markRecord)).toBe(true)
    expect(isPdfBookmarkRecord(bookmarkRecord)).toBe(true)
    expect(validateV1IpcResponse(create, { ok: true, value: markRecord }, markReq)).toBe(true)
    expect(validateV1IpcResponse(create, { ok: true, value: bookmarkRecord }, bookmarkReq)).toBe(true)
    expect(validateV1IpcResponse(create, { ok: true, value: { ...markRecord, start: createPdfLocator(0) } }, markReq)).toBe(false)
    expect(validateV1IpcResponse(list, { ok: true, value: { items: [bookmarkRecord], nextCursor: null } }, { bookId, cursor: null, pageSize: 10 })).toBe(true)
    expect(validateV1IpcResponse(listMarks, { ok: true, value: { items: [markRecord], nextCursor: null } }, { bookId, cursor: null, pageSize: 10 })).toBe(true)
  })
})

describe('PdfChapterPanel 目录面板', () => {
  const outline: PdfOutlineItem[] = [
    {
      title: '第一编',
      locator: null,
      children: [
        { title: 'Harbor', locator: createPdfLocator(0), children: [] },
        { title: 'Pier', locator: createPdfLocator(1), children: [] },
      ],
    },
    { title: 'Return', locator: createPdfLocator(2), children: [] },
  ]

  it('渲染层级缩进、分组标题、当前页状态，并支持点击跳转与 Escape 关闭', () => {
    const onNavigate = vi.fn()
    const onClose = vi.fn()
    render(
      <PdfChapterPanel
        items={outline}
        truncated
        activePageIndex={1}
        onNavigate={onNavigate}
        onClose={onClose}
      />,
    )

    expect(screen.getByText('第一编').tagName).toBe('SPAN')
    expect(screen.getByText(/目录条目过多/)).toBeTruthy()
    const pierButton = screen.getByRole('button', { name: /Pier/ })
    expect(pierButton.getAttribute('aria-current')).toBe('location')
    fireEvent.click(screen.getByRole('button', { name: /Return/ }))
    expect(onNavigate).toHaveBeenCalledWith(createPdfLocator(2))

    fireEvent.keyDown(screen.getByRole('region', { name: '目录' }), { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('空目录时显示明确空状态', () => {
    render(<PdfChapterPanel items={[]} activePageIndex={0} onNavigate={vi.fn()} onClose={vi.fn()} />)
    expect(screen.getByRole('status').textContent).toBe('本书未提供目录。')
  })
})

describe('PDF 全文搜索与扫描件降级', () => {
  const index: PdfDocumentTextIndex = {
    pageCount: 3,
    textPageCount: 3,
    totalCharacters: 60,
    isScanned: false,
    ocrSupported: false,
    pages: [
      { pageIndex: 0, text: 'Harbor morning light.', hasText: true, locator: createPdfLocator(0) },
      { pageIndex: 1, text: 'Pier lantern and harbor mist.', hasText: true, locator: createPdfLocator(1) },
      { pageIndex: 2, text: 'Return at dusk.', hasText: true, locator: createPdfLocator(2) },
    ],
  }

  it('支持大小写不敏感检索、片段高亮和结果上限截断', () => {
    const found = searchPdfDocumentText(index, 'HARBOR')
    expect(found.total).toBe(2)
    expect(found.truncated).toBe(false)
    expect(found.hits.map(h => h.pageIndex)).toEqual([0, 1])
    expect(found.hits[0]?.snippet.match).toBe('Harbor')
    expect(found.hits[1]?.locator.quote?.exact).toBe('harbor')

    const limited = searchPdfDocumentText(index, 'harbor', { maxHits: 1 })
    expect(limited.total).toBe(2)
    expect(limited.hits).toHaveLength(1)
    expect(limited.truncated).toBe(true)
  })

  it('PdfSearchPanel 索引文字型 PDF、执行检索、支持上一项/下一项及关闭清高亮', async () => {
    const doc = createMockPdfDoc(['Alpha first page', 'Second alpha match'])
    const onIndexReady = vi.fn()
    const onSelectHit = vi.fn()
    const onClearHighlight = vi.fn()
    const onClose = vi.fn()

    render(
      <PdfSearchPanel
        bookId="book-1"
        contentHash={'b'.repeat(64)}
        document={doc}
        cachedIndex={null}
        onIndexReady={onIndexReady}
        onSelectHit={onSelectHit}
        onClearHighlight={onClearHighlight}
        onClose={onClose}
      />,
    )

    await waitFor(() => expect(onIndexReady).toHaveBeenCalledTimes(1))
    const input = screen.getByLabelText('搜索正文')
    fireEvent.change(input, { target: { value: 'alpha' } })
    fireEvent.submit(input.closest('form')!)

    expect(onSelectHit).toHaveBeenCalledTimes(1)
    expect(onSelectHit.mock.calls[0]?.[0].pageIndex).toBe(0)
    expect(screen.getByRole('status').textContent).toContain('共 2 处匹配')

    fireEvent.click(screen.getByRole('button', { name: '下一项' }))
    expect(onSelectHit).toHaveBeenCalledTimes(2)
    expect(onSelectHit.mock.calls[1]?.[0].pageIndex).toBe(1)

    fireEvent.click(screen.getByRole('button', { name: '上一项' }))
    expect(onSelectHit).toHaveBeenCalledTimes(3)
    expect(onSelectHit.mock.calls[2]?.[0].pageIndex).toBe(0)

    fireEvent.keyDown(screen.getByRole('region', { name: '书内搜索' }), { key: 'Escape' })
    expect(onClearHighlight).toHaveBeenCalled()
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('扫描型 PDF 显示无文字层且不提供 OCR 的降级提示，隐藏搜索框', async () => {
    const scannedDoc = createMockPdfDoc(['', ''])
    render(
      <PdfSearchPanel
        bookId="book-scan"
        contentHash={'c'.repeat(64)}
        document={scannedDoc}
        cachedIndex={null}
        onIndexReady={vi.fn()}
        onSelectHit={vi.fn()}
        onClose={vi.fn()}
      />,
    )

    await waitFor(() => {
      expect(screen.getByRole('status').textContent).toContain('扫描件')
      expect(screen.getByRole('status').textContent).toContain('不提供 OCR')
    })
    expect(screen.queryByLabelText('搜索正文')).toBeNull()
  })
})

describe('PDF 选区捕获、页内批注叠加层与搜索高亮', () => {
  it('将文字层 DOM 选区捕获为带归一化坐标和 quote 的 PdfLocator，并渲染页内批注与搜索高亮', async () => {
    const doc = createMockPdfDoc(['Hello PDF annotation'])
    const bookId = 'af59a7fb-ff39-4ec1-aa2e-6b38a764dc90'
    const contentHash = 'd'.repeat(64)
    const marks: AnnotationRecord[] = [
      {
        id: 'mark-box',
        bookId,
        kind: 'highlight',
        start: createPdfLocator(0, { x: 0.1, y: 0.15 }, { exact: 'PDF' }),
        end: createPdfLocator(0, { x: 0.4, y: 0.2 }),
        chapterId: null,
        chapterTitle: '第 1 页',
        quote: 'PDF',
        note: null,
        createdAt: '2026-12-18T10:00:00.000Z',
        updatedAt: '2026-12-18T10:00:00.000Z',
      },
      {
        id: 'mark-page',
        bookId,
        kind: 'note',
        start: createPdfLocator(0),
        end: createPdfLocator(0),
        chapterId: null,
        chapterTitle: '第 1 页',
        quote: 'Hello',
        note: '页级批注',
        createdAt: '2026-12-18T10:00:00.000Z',
        updatedAt: '2026-12-18T10:00:00.000Z',
      },
    ]

    const { container } = render(
      <PdfReaderView
        bookId={bookId}
        contentHash={contentHash}
        document={doc}
        marks={marks}
        searchHighlight={{ pageIndex: 0, keyword: 'annotation', matchOffset: 10 }}
        initialDisplayMode="single"
        initialZoomMode="custom"
        initialScale={1}
      />,
    )

    await waitFor(() => {
      expect(container.querySelector('[data-pdf-run-index="0"]')).not.toBeNull()
    })

    // 校验页内选区批注矩形、页级批注徽章和搜索高亮层均已渲染
    const boxMark = container.querySelector<HTMLElement>('[data-pdf-mark-id="mark-box"]')
    expect(boxMark?.className).toContain('pdf-mark-highlight')
    expect(boxMark?.style.left).toBe('10%')
    expect(boxMark?.style.top).toBe('15%')

    const pageMark = container.querySelector<HTMLElement>('[data-pdf-mark-id="mark-page"]')
    expect(pageMark?.className).toContain('pdf-mark-page-badge')

    const searchBox = container.querySelector<HTMLElement>('[data-pdf-search-highlight="active"]')
    expect(searchBox).not.toBeNull()

    // 构造真实文字层 DOM 选区并校验 capturePdfAnnotationSelection 输出
    const run = container.querySelector<HTMLElement>('[data-pdf-run-index="0"]')!
    const textNode = run.firstChild!
    const range = document.createRange()
    range.setStart(textNode, 6)
    range.setEnd(textNode, 9)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)

    const pdfRoot = container.querySelector<HTMLElement>('.pdf-reader')!
    const fakeContent: BookContent = {
      book: {
        id: bookId,
        title: 'Test PDF',
        originalFileName: 'test.pdf',
        originalPath: 'test.pdf',
        format: 'pdf',
        sourceEncoding: 'utf-8',
        contentHash,
        contentLength: 0,
        importedAt: '2026-12-18T10:00:00.000Z',
        lastReadAt: null,
        progress: { anchorOffset: 0, percentage: 0, locator: createPdfLocator(0), updatedAt: null },
      },
      text: '',
      pdf: { bytes: new Uint8Array([37, 80, 68, 70]) },
    }
    const captured = capturePdfAnnotationSelection(pdfRoot, fakeContent, selection)
    expect(captured).not.toBeNull()
    expect(captured).not.toBe('too-long')
    if (captured && captured !== 'too-long') {
      expect(captured.quote).toBe('PDF')
      expect(captured.start.format).toBe('pdf')
      expect(captured.end.format).toBe('pdf')
      if (captured.start.format === 'pdf' && captured.end.format === 'pdf') {
        expect(captured.start.pageIndex).toBe(0)
        expect(captured.end.pageIndex).toBe(0)
        expect(captured.start.quote?.exact).toBe('PDF')
        expect(captured.start.x).toBeGreaterThanOrEqual(0)
        expect(captured.start.y).toBeGreaterThanOrEqual(0)
      }
    }
  })
})
