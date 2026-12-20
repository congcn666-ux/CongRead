import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { EpubRenderPayload } from '../../src/shared/epub'
import type { CongReadApi } from '../../src/shared/ipc-contract'
import { createEpubLocator } from '../../src/shared/locator'
import { DEFAULT_READER_SETTINGS } from '../../src/shared/models'
import { DEFAULT_READER_TYPOGRAPHY } from '../../src/shared/reader-typography'
import { EpubReflowView } from '../../src/renderer/features/epub/EpubReflowView'
import { BatchStatus } from '../../src/renderer/pages/BatchStatus'
import { ReaderPage } from '../../src/renderer/pages/ReaderPage'
import { useAppStore } from '../../src/renderer/stores/app-store'

const BOOK_ID = '66666666-6666-4666-8666-666666666666'

function mockReadFailure(code: 'DRM_NOT_SUPPORTED' | 'DECODE_FAILED' | 'UNSUPPORTED_FILE', message: string) {
  window.congRead = {
    readBook: vi.fn().mockResolvedValue({ ok: false, error: { code, message } }),
    listBooks: vi.fn().mockResolvedValue({ ok: true, value: [] }),
    onFullscreenChanged: vi.fn().mockReturnValue(() => undefined),
  } as unknown as CongReadApi
  useAppStore.setState({
    ...DEFAULT_READER_SETTINGS,
    page: 'reader',
    selectedBookId: BOOK_ID,
    preloadedContent: null,
    launchTarget: null,
    books: [],
    loading: false,
    error: null,
  })
}

afterEach(() => {
  cleanup()
  useAppStore.setState({
    ...DEFAULT_READER_SETTINGS,
    page: 'library',
    selectedBookId: null,
    preloadedContent: null,
    launchTarget: null,
    batch: null,
    books: [],
    loading: false,
    error: null,
  })
})

describe('F19-09 EPUB 异常与资源缺失界面状态', () => {
  it('批量导入面板清晰区分成功、加密、损坏、不兼容、超大与重复结果', () => {
    useAppStore.setState({
      batch: {
        id: 'batch-epub-errors',
        total: 6,
        cancelling: false,
        finished: true,
        items: [
          { index: 0, name: 'coast.epub', code: null },
          { index: 1, name: 'drm.epub', code: 'DRM_NOT_SUPPORTED' },
          { index: 2, name: 'broken.epub', code: 'DECODE_FAILED' },
          { index: 3, name: 'v4.epub', code: 'UNSUPPORTED_FILE' },
          { index: 4, name: 'bomb.epub', code: 'FILE_TOO_LARGE' },
          { index: 5, name: 'dup.epub', code: 'DUPLICATE_BOOK' },
        ],
      },
    })

    render(<BatchStatus />)
    expect(screen.getByText('已导入 1 本，重复 1 本，失败 4 本，取消 0 本。')).toBeTruthy()
    expect(screen.getByText('受 DRM 保护')).toBeTruthy()
    expect(screen.getByText('文件已损坏或无法解析')).toBeTruthy()
    expect(screen.getByText('不支持此格式')).toBeTruthy()
    expect(screen.getByText('文件或内部资源超限')).toBeTruthy()
    expect(screen.getByText('重复')).toBeTruthy()
  })

  it.each([
    ['DRM_NOT_SUPPORTED', '暂不支持受 DRM 保护的书籍。', '暂不支持加密书籍'],
    ['DECODE_FAILED', '文件内容损坏或与所选格式不符。', '书籍文件已损坏'],
    ['UNSUPPORTED_FILE', '暂不支持此文件格式。', '暂不支持该格式'],
  ] as const)('阅读页打开失败 (%s) 时展示明确用户态与返回书架入口', async (code, message, heading) => {
    mockReadFailure(code, message)
    render(<ReaderPage onOpenTheme={vi.fn()} />)

    await waitFor(() => expect(screen.getByRole('heading', { name: heading })).toBeTruthy())
    expect(screen.getByRole('alert').textContent).toContain(message)
    expect(screen.getByRole('button', { name: '返回书架' })).toBeTruthy()
  })

  it('资源缺失提示与运行时图片加载失败降级为占位，正文保持可读', async () => {
    const payload: EpubRenderPayload = {
      bookId: BOOK_ID,
      version: 3,
      language: 'zh-CN',
      missingResources: ['OPS/images/missing-cover.png'],
      blockedCount: 0,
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
      ],
      chapters: [
        {
          spineIndex: 0,
          path: 'OPS/text/a.xhtml',
          lang: 'zh-CN',
          html: '<h1 data-epub-id="pier">渡口</h1><p>潮水在石阶上写了一行字。</p>'
            + '<span class="epub-missing-image" data-epub-missing-src="OPS/images/missing-cover.png">海岸</span>'
            + '<img src="congread-epub://book/66666666-6666-4666-8666-666666666666/OPS/images/corrupt.png" data-epub-src="OPS/images/corrupt.png" alt="损坏插图" />',
          css: '',
          visibleText: '渡口\n潮水在石阶上写了一行字。',
          textOffset: 0,
          rootCfi: 'epubcfi(/6/2!/4)',
          missingResources: ['OPS/images/missing-cover.png'],
          blockedCount: 0,
        },
      ],
    }

    const { container } = render(<EpubReflowView payload={payload} typography={DEFAULT_READER_TYPOGRAPHY} />)
    expect(screen.getByRole('status').textContent).toContain('1 项插图或样式资源缺失')
    expect(screen.getByText('潮水在石阶上写了一行字。')).toBeTruthy()

    const runtimeImg = container.querySelector('img')
    expect(runtimeImg).not.toBeNull()
    fireEvent.error(runtimeImg!)

    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('2 项插图或样式资源缺失'))
    expect(container.querySelector('img')).toBeNull()
    const placeholders = container.querySelectorAll('.epub-missing-image[role="img"]')
    expect(placeholders).toHaveLength(2)
    expect(placeholders[1]?.textContent).toBe('损坏插图')
    expect(screen.getByText('潮水在石阶上写了一行字。')).toBeTruthy()
  })
})
