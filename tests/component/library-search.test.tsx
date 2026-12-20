import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { LibraryPage } from '../../src/renderer/pages/LibraryPage'
import { LibrarySearchPage } from '../../src/renderer/pages/LibrarySearchPage'
import { useAppStore } from '../../src/renderer/stores/app-store'
import type { CongReadApi } from '../../src/shared/ipc-contract'
import type { Book } from '../../src/shared/models'
import { DEFAULT_FONT_SIZE, DEFAULT_READER_SETTINGS } from '../../src/shared/models'
import type { SearchPage } from '../../src/shared/search'

const bookA: Book = {
  id: '11111111-1111-4111-8111-111111111111',
  title: '星海远航',
  originalFileName: '星海远航.txt',
  originalPath: 'C:\\星海远航.txt',
  sourceEncoding: 'utf-8',
  contentHash: 'a'.repeat(64),
  contentLength: 100,
  importedAt: '2026-01-01T00:00:00.000Z',
  lastReadAt: null,
  progress: { anchorOffset: 0, percentage: 0, updatedAt: null },
}

const bookB: Book = {
  id: '22222222-2222-4222-8222-222222222222',
  title: '山居旧札',
  originalFileName: '山居旧札.txt',
  originalPath: 'C:\\山居旧札.txt',
  sourceEncoding: 'utf-8',
  contentHash: 'b'.repeat(64),
  contentLength: 100,
  importedAt: '2026-01-02T00:00:00.000Z',
  lastReadAt: null,
  progress: { anchorOffset: 0, percentage: 0, updatedAt: null },
}

function makeMockApi(
  queryCancellable: CongReadApi['search']['queryCancellable'],
  cancel: CongReadApi['search']['cancel'] = vi.fn(async (req) => ({
    ok: true as const,
    value: { schemaVersion: 1 as const, clientId: req.clientId, requestId: req.requestId, accepted: true },
  })),
): CongReadApi {
  const unavailable = { ok: false as const, error: { code: 'INTERNAL_ERROR' as const, message: '未接入测试。' } }
  return {
    stats: { activity: vi.fn().mockResolvedValue({ ok: true, value: true }), summary: vi.fn().mockResolvedValue(unavailable), clear: vi.fn().mockResolvedValue(unavailable) },
    library: {
      shelfPage: vi.fn().mockResolvedValue({ ok: true, value: { items: [], nextCursor: null } }),
      trashPage: vi.fn().mockResolvedValue({ ok: true, value: { items: [], nextCursor: null } }),
      restoreBook: vi.fn().mockResolvedValue(unavailable),
      purgeBook: vi.fn().mockResolvedValue(unavailable),
      emptyTrash: vi.fn().mockResolvedValue(unavailable),
      emptyTrashStatus: vi.fn().mockResolvedValue(unavailable),
      tagPage: vi.fn().mockResolvedValue({ ok: true, value: { items: [], nextCursor: null } }),
      organize: vi.fn().mockResolvedValue(unavailable),
      saveTag: vi.fn().mockResolvedValue(unavailable),
      deleteTag: vi.fn().mockResolvedValue(unavailable),
      metadata: vi.fn().mockResolvedValue(unavailable),
      cover: vi.fn().mockResolvedValue(unavailable),
      list: vi.fn().mockResolvedValue(unavailable),
      importFiles: vi.fn().mockResolvedValue(unavailable),
    },
    reader: { open: vi.fn().mockResolvedValue(unavailable), updateProgress: vi.fn().mockResolvedValue(unavailable) },
    annotations: {
      exportBook: vi.fn().mockResolvedValue(unavailable),
      list: vi.fn().mockResolvedValue(unavailable),
      create: vi.fn().mockResolvedValue(unavailable),
      deleteBookmark: vi.fn().mockResolvedValue(unavailable),
      listMarks: vi.fn().mockResolvedValue(unavailable),
      update: vi.fn().mockResolvedValue(unavailable),
      deleteMark: vi.fn().mockResolvedValue(unavailable),
    },
    backup: { create: vi.fn().mockResolvedValue(unavailable), restore: vi.fn().mockResolvedValue(unavailable) },
    updates: {
      check: vi.fn().mockResolvedValue(unavailable),
      prompt: vi.fn().mockResolvedValue({ ok: true, value: {
        revision: 0, consented: false, release: null,
        status: { phase: 'idle', receivedBytes: 0, totalBytes: null, error: null },
      } }),
      decide: vi.fn().mockResolvedValue(unavailable),
      settings: vi.fn().mockResolvedValue({ ok: true, value: { checkOnStartup: true } }),
      subscribe: vi.fn(() => () => undefined),
    },
    tasks: { cancel: vi.fn().mockResolvedValue(unavailable), subscribe: vi.fn(() => () => undefined) },
    search: {
      query: vi.fn().mockResolvedValue(unavailable),
      status: vi.fn().mockResolvedValue(unavailable),
      queryCancellable,
      cancel,
    },
    chapters: {
      hide: vi.fn().mockResolvedValue(unavailable),
      hiddenStatus: vi.fn().mockResolvedValue(unavailable),
      hiddenPage: vi.fn().mockResolvedValue(unavailable),
      restore: vi.fn().mockResolvedValue(unavailable),
      status: vi.fn().mockResolvedValue(unavailable),
      page: vi.fn().mockResolvedValue(unavailable),
      locate: vi.fn().mockResolvedValue(unavailable),
    },
    listBooks: vi.fn().mockResolvedValue({ ok: true, value: [bookA, bookB] }),
    onFileDrop: vi.fn(() => vi.fn()),
    onBatchProgress: vi.fn(() => vi.fn()),
    batchReport: vi.fn().mockResolvedValue({ ok: true, value: true }),
    cancelBatch: vi.fn().mockResolvedValue({ ok: true, value: true }),
    chooseAndImportBook: vi.fn().mockResolvedValue(unavailable),
    readBook: vi.fn().mockResolvedValue(unavailable),
    previewEncoding: vi.fn(),
    switchEncoding: vi.fn(),
    cancelEncoding: vi.fn(),
    deleteBook: vi.fn().mockResolvedValue(unavailable),
    updateProgress: vi.fn().mockResolvedValue(unavailable),
    getSettings: vi.fn().mockResolvedValue({ ok: true, value: { ...DEFAULT_READER_SETTINGS, themeMode: 'light' as const } }),
    updateSettings: vi.fn().mockResolvedValue({ ok: true, value: { ...DEFAULT_READER_SETTINGS, themeMode: 'light' as const } }),
    toggleFullscreen: vi.fn(),
    exitFullscreen: vi.fn(),
    onFullscreenChanged: vi.fn(() => vi.fn()),
    onBeforeClose: vi.fn(() => vi.fn()),
    onPowerStateChanged: vi.fn(() => vi.fn()),
    confirmClose: vi.fn(),
  }
}

function pageResult(req: { clientId: string; requestId: number }, page: SearchPage) {
  return { ok: true as const, value: { schemaVersion: 1 as const, clientId: req.clientId, requestId: req.requestId, page } }
}

describe('F17-05 全局搜索入口、筛选、分组与状态提示 UI', () => {
  beforeEach(() => {
    class MockHighlight extends Set<AbstractRange> { priority = 0 }
    vi.stubGlobal('CSS', { highlights: new Map<string, MockHighlight>() })
    vi.stubGlobal('Highlight', MockHighlight)
    useAppStore.setState({
      page: 'library',
      books: [bookA, bookB],
      selectedBookId: null,
      preloadedContent: null,
      launchTarget: null,
      ...DEFAULT_READER_SETTINGS,
      fontSize: DEFAULT_FONT_SIZE,
      themeMode: 'light',
      savingTheme: false,
      loading: false,
      error: null,
      batch: null,
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('从书架入口按钮和快捷键打开全库搜索，返回后恢复焦点', async () => {
    const queryCancellable = vi.fn<CongReadApi['search']['queryCancellable']>()
    window.congRead = makeMockApi(queryCancellable)
    const user = userEvent.setup()

    render(<LibraryPage onOpenTheme={vi.fn()} />)
    const entry = screen.getByRole('button', { name: '全库搜索' })
    await user.click(entry)
    expect(await screen.findByRole('heading', { name: '全书库搜索' })).toBeInTheDocument()
    expect(screen.getByRole('searchbox', { name: '全书库搜索关键词' })).toHaveFocus()

    await user.click(screen.getByRole('button', { name: '← 返回书架' }))
    expect(screen.getByRole('heading', { name: 'CongRead' })).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: '全库搜索' })).toHaveFocus())

    fireEvent.keyDown(window, { key: 'F', ctrlKey: true, shiftKey: true })
    expect(await screen.findByRole('heading', { name: '全书库搜索' })).toBeInTheDocument()
  })

  it('支持查询、筛选、按书籍/按类型/顺序视图切换、纯文本高亮和分页加载更多', async () => {
    const queryCancellable = vi.fn<CongReadApi['search']['queryCancellable']>(async (req) => {
      if (req.query.cursor === 'page-2') {
        return pageResult(req, {
          schemaVersion: 1,
          state: 'ready',
          total: 2,
          nextCursor: null,
          indexGeneration: 'gen-1',
          coverage: { indexedBooks: 2, pendingBooks: 0, failedBooks: 0, unsupportedBooks: 0 },
          groups: {
            byBook: [{ bookId: bookA.id, count: 1 }, { bookId: bookB.id, count: 1 }],
            byField: [{ field: 'body', count: 1 }, { field: 'note', count: 1 }],
            truncatedBooks: false,
          },
          items: [{
            id: 'hit-2',
            bookId: bookB.id,
            sourceId: 'note-1',
            field: 'note',
            locator: { schemaVersion: 1, format: 'txt', offset: 12 },
            matchOffset: 0,
            matchLength: 2,
            snippet: { text: '批注里的星海记录', highlight: { start: 4, end: 6 } },
          }],
        })
      }
      return pageResult(req, {
        schemaVersion: 1,
        state: 'ready',
        total: 2,
        nextCursor: 'page-2',
        indexGeneration: 'gen-1',
        coverage: { indexedBooks: 2, pendingBooks: 0, failedBooks: 0, unsupportedBooks: 0 },
        groups: {
          byBook: [{ bookId: bookA.id, count: 1 }, { bookId: bookB.id, count: 1 }],
          byField: [{ field: 'body', count: 1 }, { field: 'note', count: 1 }],
          truncatedBooks: false,
        },
        items: [{
          id: 'hit-1',
          bookId: bookA.id,
          sourceId: 'body',
          field: 'body',
          locator: { schemaVersion: 1, format: 'txt', offset: 8 },
          matchOffset: 8,
          matchLength: 2,
          snippet: { text: '<script>星海</script>', highlight: { start: 8, end: 10 } },
        }],
      })
    })
    window.congRead = makeMockApi(queryCancellable)
    const onSelectHit = vi.fn()
    const user = userEvent.setup()

    render(<LibrarySearchPage books={[bookA, bookB]} onBack={vi.fn()} onSelectHit={onSelectHit} />)
    const input = screen.getByRole('searchbox', { name: '全书库搜索关键词' })
    await user.type(input, '星海{enter}')

    await waitFor(() => expect(screen.getByText(/共找到 2 条结果/)).toBeInTheDocument())
    // 验证纯文本高亮，绝不注入 script 元素
    expect(document.querySelector('script')).toBeNull()
    expect(screen.getByText('<script>', { exact: false })).toBeInTheDocument()
    expect(screen.getByText('星海', { selector: 'mark' })).toBeInTheDocument()

    // 加载更多追加第 2 页
    await user.click(screen.getByRole('button', { name: /加载更多/ }))
    await waitFor(() => expect(screen.getByText(/批注里的/)).toBeInTheDocument())
    // 等输入防抖窗口结束，手动提交不能再次触发首页查询覆盖已追加的笔记。
    await new Promise(resolve => setTimeout(resolve, 230))
    expect(queryCancellable).toHaveBeenCalledTimes(2)
    expect(queryCancellable).toHaveBeenLastCalledWith(expect.objectContaining({
      query: expect.objectContaining({ cursor: 'page-2', scope: { kind: 'library' } }),
    }))

    // 切换按类型分组与顺序列表
    await user.click(screen.getByRole('button', { name: '按类型分组' }))
    expect(screen.getByRole('heading', { name: '正文' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '笔记' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '顺序列表' }))
    expect(screen.getByRole('region', { name: '全部搜索结果' })).toBeInTheDocument()

    // 按类型、书籍、格式筛选正确透传到请求
    await user.click(within(screen.getByRole('group', { name: '按内容类型筛选' })).getByRole('button', { name: /^笔记/ }))
    await user.selectOptions(screen.getByRole('combobox', { name: '按书籍筛选' }), bookB.id)
    await user.selectOptions(screen.getByRole('combobox', { name: '按格式筛选' }), 'txt')

    await waitFor(() => {
      const last = queryCancellable.mock.calls.at(-1)?.[0]
      expect(last?.query.filters).toEqual({
        fields: ['note'],
        formats: ['txt'],
        bookIds: [bookB.id],
        includeDeleted: false,
      })
    })
  })

  it('明确区分未完成索引（unavailable / partial）、真实无结果与失败态，不把未索引误报为无结果', async () => {
    let mode: 'unavailable' | 'partial-zero' | 'ready-zero' | 'error' = 'unavailable'
    const queryCancellable = vi.fn<CongReadApi['search']['queryCancellable']>(async (req) => {
      if (mode === 'error') {
        return { ok: false as const, error: { code: 'STORAGE_FAILED' as const, message: '存储错误' } }
      }
      if (mode === 'unavailable') {
        return pageResult(req, {
          schemaVersion: 1,
          state: 'unavailable',
          total: null,
          nextCursor: null,
          indexGeneration: null,
          coverage: { indexedBooks: 0, pendingBooks: 2, failedBooks: 1, unsupportedBooks: 0 },
          items: [],
        })
      }
      if (mode === 'partial-zero') {
        return pageResult(req, {
          schemaVersion: 1,
          state: 'partial',
          total: 0,
          nextCursor: null,
          indexGeneration: 'gen-2',
          coverage: { indexedBooks: 1, pendingBooks: 1, failedBooks: 0, unsupportedBooks: 0 },
          groups: { byBook: [], byField: [], truncatedBooks: false },
          items: [],
        })
      }
      return pageResult(req, {
        schemaVersion: 1,
        state: 'ready',
        total: 0,
        nextCursor: null,
        indexGeneration: 'gen-3',
        coverage: { indexedBooks: 2, pendingBooks: 0, failedBooks: 0, unsupportedBooks: 0 },
        groups: { byBook: [], byField: [], truncatedBooks: false },
        items: [],
      })
    })
    window.congRead = makeMockApi(queryCancellable)
    const user = userEvent.setup()

    render(<LibrarySearchPage books={[bookA, bookB]} onBack={vi.fn()} />)
    await user.type(screen.getByRole('searchbox', { name: '全书库搜索关键词' }), '松涛{enter}')

    // 1. unavailable：提示索引尚未就绪，显示未完成数量，绝不显示“未找到匹配结果”
    await waitFor(() => expect(screen.getByRole('heading', { name: '索引尚未就绪，暂无法确认搜索结果' })).toBeInTheDocument())
    expect(screen.getByText(/2 本尚未完成索引/)).toBeInTheDocument()
    expect(screen.getByText(/1 本索引失败/)).toBeInTheDocument()
    expect(screen.queryByText('未找到匹配结果')).not.toBeInTheDocument()

    // 2. partial + 0 命中：提示已索引中暂未找到且仍有未完成索引的书籍
    mode = 'partial-zero'
    await user.click(screen.getByRole('button', { name: '重新检查' }))
    await waitFor(() => expect(screen.getByRole('heading', { name: '已索引书籍中暂未找到匹配内容' })).toBeInTheDocument())
    expect(screen.getByText(/另有 1 本尚未完成索引/)).toBeInTheDocument()

    // 3. ready + 0 命中：明确提示未找到匹配结果（已排除回收站）
    mode = 'ready-zero'
    await user.click(screen.getByRole('button', { name: '刷新结果' }))
    await waitFor(() => expect(screen.getByRole('heading', { name: '未找到匹配结果' })).toBeInTheDocument())
    expect(screen.getByText(/默认已排除回收站/)).toBeInTheDocument()

    // 4. 失败态：展示 alert 和重试按钮
    mode = 'error'
    await user.click(screen.getByRole('button', { name: '搜索' }))
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument())
    expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument()
  })

  it('F17-06 根据结果类型跳转正文定位、批注详情高亮，并优雅处理已删除书籍与失效结果', async () => {
    const bookText = '第一章 启程\n\n' + '普通段落内容。'.repeat(20) + '\n\n星海坐标在此处。\n'
    const bodyOffset = bookText.indexOf('星海坐标')
    const fullBookA: Book = { ...bookA, contentLength: bookText.length }
    let bookDeleted = false
    let markDeleted = false

    const queryCancellable = vi.fn<CongReadApi['search']['queryCancellable']>(async (req) => {
      if (bookDeleted) {
        return pageResult(req, {
          schemaVersion: 1,
          state: 'ready',
          total: 0,
          nextCursor: null,
          indexGeneration: 'gen-after-delete',
          coverage: { indexedBooks: 1, pendingBooks: 0, failedBooks: 0, unsupportedBooks: 0 },
          groups: { byBook: [], byField: [], truncatedBooks: false },
          items: [],
        })
      }
      return pageResult(req, {
        schemaVersion: 1,
        state: 'ready',
        total: 3,
        nextCursor: null,
        indexGeneration: 'gen-jump',
        coverage: { indexedBooks: 2, pendingBooks: 0, failedBooks: 0, unsupportedBooks: 0 },
        groups: {
          byBook: [{ bookId: fullBookA.id, count: 3 }],
          byField: [
            { field: 'body', count: 1 },
            { field: 'bookmark', count: 1 },
            { field: 'note', count: 1 },
          ],
          truncatedBooks: false,
        },
        items: [
          {
            id: 'hit-body',
            bookId: fullBookA.id,
            sourceId: 'body',
            field: 'body',
            locator: { schemaVersion: 1, format: 'txt', offset: bodyOffset },
            matchOffset: bodyOffset,
            matchLength: 4,
            snippet: { text: '星海坐标在此处。', highlight: { start: 0, end: 4 } },
          },
          {
            id: 'hit-note',
            bookId: fullBookA.id,
            sourceId: 'mark:note:abc',
            field: 'note',
            locator: { schemaVersion: 1, format: 'txt', offset: bodyOffset },
            matchOffset: 0,
            matchLength: 4,
            snippet: { text: '关于星海坐标的批注笔记', highlight: { start: 2, end: 6 } },
          },
          {
            id: 'hit-orphan-bookmark',
            bookId: fullBookA.id,
            sourceId: 'orphan:bm1',
            field: 'bookmark',
            locator: { schemaVersion: 1, format: 'txt', offset: 0 },
            matchOffset: 0,
            matchLength: 4,
            snippet: { text: '星海坐标书签', highlight: { start: 0, end: 4 } },
          },
        ],
      })
    })

    const api = makeMockApi(queryCancellable)
    api.listBooks = vi.fn(async () => ({ ok: true as const, value: bookDeleted ? [bookB] : [fullBookA, bookB] }))
    api.readBook = vi.fn(async (id: string) => {
      if (bookDeleted && id === fullBookA.id) {
        return { ok: false as const, error: { code: 'BOOK_NOT_FOUND' as const, message: '这本书已不在书架中。' } }
      }
      return { ok: true as const, value: { book: fullBookA, text: bookText } }
    })
    api.annotations.listMarks = vi.fn(async () => ({
      ok: true as const,
      value: {
        items: markDeleted ? [] : [{
          id: 'mark-1',
          kind: 'note' as const,
          bookId: fullBookA.id,
          start: { schemaVersion: 1 as const, format: 'txt' as const, offset: bodyOffset },
          end: { schemaVersion: 1 as const, format: 'txt' as const, offset: bodyOffset + 4 },
          chapterId: null,
          chapterTitle: '第一章 启程',
          quote: '星海坐标',
          note: '关于星海坐标的批注笔记',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        }],
        nextCursor: null,
      },
    }))
    api.annotations.list = vi.fn(async () => ({ ok: true as const, value: { items: [], nextCursor: null } }))
    api.search.status = vi.fn(async () => ({
      ok: true as const,
      value: {
        schemaVersion: 1 as const,
        bookId: fullBookA.id,
        state: 'ready' as const,
        staleReason: null,
        contentHash: fullBookA.contentHash,
        indexedContentHash: fullBookA.contentHash,
        indexVersion: 1,
        updatedAt: '2026-01-01T00:00:00.000Z',
        taskId: null,
        errorCode: null,
      },
    }))
    window.congRead = api

    const user = userEvent.setup()
    render(<App />)
    await waitFor(() => expect(screen.getByRole('button', { name: '全库搜索' })).toBeInTheDocument())

    // 1. 点击 note 命中：打开书籍并自动展开批注面板且高亮对应批注
    await user.click(screen.getByRole('button', { name: '全库搜索' }))
    await user.type(screen.getByRole('searchbox', { name: '全书库搜索关键词' }), '星海坐标{enter}')
    await waitFor(() => expect(screen.getByText(/共找到 3 条结果/)).toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: /关于星海坐标的批注笔记/ }))

    await waitFor(() => expect(screen.getByRole('region', { name: '批注列表' })).toBeInTheDocument())
    const highlighted = document.querySelector('.annotation-panel li[data-highlighted="true"]')
    expect(highlighted).not.toBeNull()
    expect(highlighted?.textContent).toContain('关于星海坐标的批注笔记')
    // 验证已跳转至非 0 的正文进度位置
    const progress = screen.getByRole('progressbar', { name: '阅读进度' })
    expect(Number(progress.getAttribute('aria-valuenow'))).toBeGreaterThan(50)

    // 2. 返回书架 -> 搜索 -> 当目标批注已被删除时，展开批注面板并提示已删除/修改
    markDeleted = true
    await user.click(screen.getByRole('button', { name: /书架/ }))
    await waitFor(() => expect(screen.getByRole('button', { name: '全库搜索' })).toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: '全库搜索' }))
    await user.type(screen.getByRole('searchbox', { name: '全书库搜索关键词' }), '星海坐标{enter}')
    await waitFor(() => expect(screen.getByText(/共找到 3 条结果/)).toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: /关于星海坐标的批注笔记/ }))

    await waitFor(() => expect(screen.getByText(/该批注可能已被删除或修改/)).toBeInTheDocument())

    // 3. 返回书架 -> 搜索 -> 点击孤立书签命中，打开书签面板并提示位置失效
    await user.click(screen.getByRole('button', { name: /书架/ }))
    await waitFor(() => expect(screen.getByRole('button', { name: '全库搜索' })).toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: '全库搜索' }))
    await user.type(screen.getByRole('searchbox', { name: '全书库搜索关键词' }), '星海坐标{enter}')
    await waitFor(() => expect(screen.getByText(/共找到 3 条结果/)).toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: /星海坐标书签/ }))

    await waitFor(() => expect(screen.getByText(/该书签对应的原文位置已失效/)).toBeInTheDocument())

    // 4. 返回书架 -> 搜索 -> 模拟书籍在点击前被移入回收站，留在搜索页显示失效提示并自动刷新列表
    await user.click(screen.getByRole('button', { name: /书架/ }))
    await waitFor(() => expect(screen.getByRole('button', { name: '全库搜索' })).toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: '全库搜索' }))
    await user.type(screen.getByRole('searchbox', { name: '全书库搜索关键词' }), '星海坐标{enter}')
    await waitFor(() => expect(screen.getByText(/共找到 3 条结果/)).toBeInTheDocument())

    bookDeleted = true
    await user.click(screen.getByRole('button', { name: /星海坐标在此处/ }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('该书籍已被移入回收站或删除'))
    await waitFor(() => expect(screen.getByRole('heading', { name: '未找到匹配结果' })).toBeInTheDocument())
  })
})
