import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AnnotationRecord } from '../../src/shared/ipc/contracts'
import type { CongReadApi } from '../../src/shared/ipc-contract'
import { createEpubLocator } from '../../src/shared/locator'
import { DEFAULT_READER_SETTINGS, type Book, type BookContent } from '../../src/shared/models'
import { ReaderPage } from '../../src/renderer/pages/ReaderPage'
import { useAppStore } from '../../src/renderer/stores/app-store'

const BOOK_ID = '22222222-2222-4222-8222-222222222222'
const CONTENT_HASH = 'a'.repeat(64)

function createEpubBookContent(): BookContent {
  const savedLocator = createEpubLocator('epubcfi(/6/4!/4/2[lamp])', 1, { exact: '灯塔' })
  const book: Book = {
    id: BOOK_ID,
    format: 'epub',
    title: '潮声手记',
    author: '岑舟',
    description: '两段海岸笔记。',
    originalFileName: 'coast.epub',
    originalPath: 'C:/books/coast.epub',
    sourceEncoding: 'utf-8',
    contentHash: CONTENT_HASH,
    contentLength: 40,
    importedAt: '2026-01-01T00:00:00.000Z',
    lastReadAt: '2026-01-02T00:00:00.000Z',
    progress: {
      anchorOffset: 0,
      percentage: 50,
      updatedAt: '2026-01-02T00:00:00.000Z',
      locator: savedLocator,
    },
  }
  return {
    book,
    text: '',
    epub: {
      bookId: BOOK_ID,
      version: 3,
      language: 'zh-CN',
      chapters: [
        {
          spineIndex: 0,
          path: 'OPS/text/a.xhtml',
          lang: 'zh-CN',
          html: '<h1 data-epub-id="pier">渡口</h1><p>潮水在石阶上写了一行字。</p>',
          css: '.congread-epub-content[data-spine-index="0"] p { text-indent: 2em; }',
          visibleText: '渡口\n潮水在石阶上写了一行字。',
          textOffset: 0,
          rootCfi: 'epubcfi(/6/2!/4)',
          missingResources: [],
          blockedCount: 0,
        },
        {
          spineIndex: 1,
          path: 'OPS/text/b.xhtml',
          lang: 'zh-CN',
          html: '<h2 data-epub-id="lamp">灯塔</h2><p>暮色里，灯塔先眨了眼。🌊</p>',
          css: '',
          visibleText: '灯塔\n暮色里，灯塔先眨了眼。🌊',
          textOffset: 18,
          rootCfi: 'epubcfi(/6/4!/4)',
          missingResources: [],
          blockedCount: 0,
        },
      ],
      navigation: [
        {
          id: `${BOOK_ID}:toc:0`,
          parentId: null,
          title: '渡口',
          level: 0,
          order: 0,
          fragment: 'pier',
          locator: createEpubLocator('epubcfi(/6/2!/4/2[pier])', 0),
        },
        {
          id: `${BOOK_ID}:toc:1`,
          parentId: `${BOOK_ID}:toc:0`,
          title: '灯塔',
          level: 1,
          order: 1,
          fragment: 'lamp',
          locator: createEpubLocator('epubcfi(/6/4!/4/2[lamp])', 1),
        },
      ],
      missingResources: [],
      blockedCount: 0,
    },
  }
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('F19-08 ReaderPage EPUB 完整交互集成', () => {
  it('支持 EPUB 重启续读恢复、多级目录导航、添加与跳转书签、批注跳转以及隐藏 TXT 编码切换', async () => {
    const content = createEpubBookContent()
    const bookmarks: AnnotationRecord[] = []
    const marks: AnnotationRecord[] = [{
      id: 'mark-1',
      bookId: BOOK_ID,
      kind: 'note',
      chapterId: null,
      chapterTitle: '灯塔',
      start: createEpubLocator('epubcfi(/6/4!/4/4/1:0)', 1, { exact: '灯塔先眨了眼' }),
      end: createEpubLocator('epubcfi(/6/4!/4/4/1:6)', 1),
      quote: '灯塔先眨了眼',
      note: '海岸夜景',
      createdAt: '2026-01-02T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
    }]

    const updateProgress = vi.fn(async (input: Parameters<CongReadApi['updateProgress']>[0]) => ({
      ok: true as const,
      value: {
        ...content.book,
        progress: {
          anchorOffset: input.anchorOffset,
          percentage: input.percentage ?? 0,
          updatedAt: '2026-01-03T00:00:00.000Z',
          ...(input.locator ? { locator: input.locator } : {}),
        },
      },
    }))

    const createAnnotation = vi.fn(async (req: Parameters<CongReadApi['annotations']['create']>[0]) => {
      const record: AnnotationRecord = {
        id: `bm-${bookmarks.length + 1}`,
        bookId: req.bookId,
        kind: req.kind,
        chapterId: null,
        chapterTitle: '渡口',
        start: req.start,
        end: req.end,
        quote: req.quote ?? '渡口',
        note: req.note,
        createdAt: '2026-01-03T00:00:00.000Z',
        updatedAt: '2026-01-03T00:00:00.000Z',
      }
      if (req.kind === 'bookmark') bookmarks.push(record)
      return { ok: true as const, value: record }
    })

    const api = {
      readBook: vi.fn(async () => ({ ok: true as const, value: content })),
      updateProgress,
      listBooks: vi.fn(async () => ({ ok: true as const, value: [content.book] })),
      getSettings: vi.fn(async () => ({ ok: true as const, value: DEFAULT_READER_SETTINGS })),
      updateSettings: vi.fn(async (patch: Partial<typeof DEFAULT_READER_SETTINGS>) => ({
        ok: true as const,
        value: { ...DEFAULT_READER_SETTINGS, ...patch },
      })),
      onFullscreenChanged: vi.fn(() => () => undefined),
      toggleFullscreen: vi.fn(),
      exitFullscreen: vi.fn(),
      onBeforeClose: vi.fn(() => () => undefined),
      confirmClose: vi.fn(),
      annotations: {
        create: createAnnotation,
        list: vi.fn(async () => ({ ok: true as const, value: { items: bookmarks, nextCursor: null } })),
        listMarks: vi.fn(async () => ({ ok: true as const, value: { items: marks, nextCursor: null } })),
        deleteBookmark: vi.fn(async () => ({ ok: true as const, value: { deleted: true } })),
        update: vi.fn(),
        deleteMark: vi.fn(),
        exportBook: vi.fn(),
      },
      search: {
        status: vi.fn(async () => ({
          ok: true as const,
          value: {
            schemaVersion: 1 as const,
            bookId: BOOK_ID,
            state: 'ready' as const,
            staleReason: null,
            contentHash: CONTENT_HASH,
            indexedContentHash: CONTENT_HASH,
            indexVersion: 1,
            updatedAt: '2026-01-02T00:00:00.000Z',
            taskId: null,
            errorCode: null,
          },
        })),
        query: vi.fn(),
        queryCancellable: vi.fn(),
        cancel: vi.fn(),
      },
      stats: {
        activity: vi.fn(async () => ({ ok: true as const, value: true })),
        summary: vi.fn(),
        clear: vi.fn(),
      },
      tasks: {
        subscribe: vi.fn(() => () => undefined),
        cancel: vi.fn(),
      },
    } as unknown as CongReadApi

    Object.defineProperty(window, 'congRead', { value: api, configurable: true })

    useAppStore.setState({
      ...DEFAULT_READER_SETTINGS,
      page: 'reader',
      books: [content.book],
      selectedBookId: BOOK_ID,
      preloadedContent: null,
      launchTarget: null,
      loading: false,
      error: null,
    })

    render(<ReaderPage onOpenTheme={() => undefined} />)

    await waitFor(() => expect(screen.getByTestId('epub-reflow-view')).toBeInTheDocument())
    expect(screen.getByText('潮水在石阶上写了一行字。')).toBeInTheDocument()
    expect(screen.getByText('暮色里，灯塔先眨了眼。🌊')).toBeInTheDocument()
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '50')

    // 打开内置多级目录面板，确认当前高亮为重启续读章节（灯塔），点击“渡口”跳转并保存 EPUB 定位
    fireEvent.click(screen.getByRole('button', { name: '目录' }))
    const lampNav = screen.getByRole('button', { name: '灯塔' })
    const pierNav = screen.getByRole('button', { name: '渡口' })
    expect(lampNav).toHaveAttribute('aria-current', 'location')
    fireEvent.click(pierNav)
    await waitFor(() => expect(updateProgress).toHaveBeenCalledWith(expect.objectContaining({
      bookId: BOOK_ID,
      locator: expect.objectContaining({ format: 'epub', spineIndex: 0, cfi: 'epubcfi(/6/2!/4/2[pier])' }),
    })))

    // 添加 EPUB 书签并打开书签面板查看
    fireEvent.click(screen.getByRole('button', { name: '添加书签' }))
    await waitFor(() => expect(createAnnotation).toHaveBeenCalledWith(expect.objectContaining({
      bookId: BOOK_ID,
      kind: 'bookmark',
      start: expect.objectContaining({ format: 'epub' }),
    })))
    fireEvent.click(screen.getByRole('button', { name: '书签' }))
    await waitFor(() => expect(screen.getByRole('region', { name: '书签列表' })).toBeInTheDocument())
    expect(screen.getByRole('button', { name: /跳转到书签/ })).toBeEnabled()

    // 打开批注面板并点击“跳回原文”
    fireEvent.click(screen.getByRole('button', { name: '批注' }))
    await waitFor(() => expect(screen.getByText('海岸夜景')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '跳回原文' }))
    await waitFor(() => expect(updateProgress).toHaveBeenCalledWith(expect.objectContaining({
      bookId: BOOK_ID,
      locator: expect.objectContaining({ format: 'epub', spineIndex: 1 }),
    })))

    // 打开排版面板，验证 EPUB 不显示 TXT 编码切换器
    fireEvent.click(screen.getByRole('button', { name: '排版' }))
    expect(screen.getByRole('region', { name: '正文排版' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /编码/ })).toBeNull()

    // 模拟第二章正文位于视口顶部，切换两次都应定位到该段而非章首。
    const paragraph = screen.getByText('暮色里，灯塔先眨了眼。🌊')
    vi.spyOn(paragraph, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 320, 36))
    const restore = vi.fn()
    paragraph.scrollIntoView = restore
    fireEvent.click(screen.getByRole('radio', { name: '左右分页' }))
    await waitFor(() => expect(restore).toHaveBeenCalledWith({ block: 'start' }))
    restore.mockClear()
    const continuous = screen.getByRole('radio', { name: '纵向滚动' })
    await waitFor(() => expect(continuous).toBeEnabled())
    fireEvent.click(continuous)
    await waitFor(() => expect(restore).toHaveBeenCalledWith({ block: 'start' }))
  })
})
