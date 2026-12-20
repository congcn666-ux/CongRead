import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  resolveEpubAnnotationLocator,
  resolvePdfAnnotationLocator,
  resolveReaderLaunchState,
  resolveTxtBookmarkOffset,
  verifyReaderSearchHit,
} from '../../src/renderer/features/reading-session/launch-resolution'
import {
  buildProgressUpdateInput,
  ReaderProgressController,
  SAVE_PROGRESS_DELAY_MS,
} from '../../src/renderer/features/reading-session/progress-controller'
import type { ReaderLaunchTarget } from '../../src/renderer/stores/app-store'
import type { AnnotationRecord } from '../../src/shared/ipc/contracts'
import { createEpubLocator, createPdfLocator, createTxtLocator } from '../../src/shared/locator'
import type { Book, BookContent, Result } from '../../src/shared/models'
import type { SearchHit } from '../../src/shared/search'
import { foldAscii } from '../../src/shared/text'

const TXT_TEXT = '第一章 雾中灯塔 Alpha 段落内容结尾。'
const BOOK_TXT: Book = {
  id: '11111111-1111-4111-8111-111111111111',
  format: 'txt',
  title: 'TXT 样书',
  originalFileName: 'book.txt',
  originalPath: '',
  sourceEncoding: 'utf-8',
  contentHash: 'a'.repeat(64),
  contentLength: TXT_TEXT.length,
  importedAt: '2026-12-20T00:00:00.000Z',
  lastReadAt: null,
  progress: { anchorOffset: 4, percentage: 16.7, updatedAt: null },
}

const BOOK_EPUB: Book = {
  ...BOOK_TXT,
  id: '22222222-2222-4222-8222-222222222222',
  format: 'epub',
  title: 'EPUB 样书',
  progress: {
    anchorOffset: 0,
    percentage: 42,
    updatedAt: null,
    locator: createEpubLocator('epubcfi(/6/4!/4/2)', 1),
  },
}

const EPUB_CONTENT: BookContent = {
  book: BOOK_EPUB,
  text: '',
  epub: {
    bookId: BOOK_EPUB.id,
    version: 3,
    language: 'zh-CN',
    chapters: [
      { spineIndex: 0, path: 'c1.xhtml', lang: 'zh-CN', html: '', css: '', visibleText: '第一章', textOffset: 0, rootCfi: 'epubcfi(/6/2!/4)', missingResources: [], blockedCount: 0 },
      { spineIndex: 1, path: 'c2.xhtml', lang: 'zh-CN', html: '', css: '', visibleText: '第二章 Alpha 内容', textOffset: 3, rootCfi: 'epubcfi(/6/4!/4)', missingResources: [], blockedCount: 0 },
    ],
    navigation: [],
    missingResources: [],
    blockedCount: 0,
  },
}

const BOOK_PDF: Book = {
  ...BOOK_TXT,
  id: '33333333-3333-4333-8333-333333333333',
  format: 'pdf',
  title: 'PDF 样书',
  progress: {
    anchorOffset: 0,
    percentage: 50,
    updatedAt: null,
    locator: createPdfLocator(5, { y: 0.3 }),
  },
}

const PDF_CONTENT: BookContent = {
  book: BOOK_PDF,
  text: '',
  pdf: { bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]) },
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('launch-resolution 单一职责单元测试', () => {
  it('foldAscii 仅折叠 ASCII 大写字母，不影响非 ASCII 字符', () => {
    expect(foldAscii('AbC中文İ123')).toBe('abc中文İ123')
  })

  it('resolveReaderLaunchState 覆盖 TXT 全部分支（body/chapter/bookmark/note 及失效回退）', () => {
    const txtContent: BookContent = { book: BOOK_TXT, text: TXT_TEXT }
    const alphaOffset = TXT_TEXT.indexOf('Alpha')

    const validBody = resolveReaderLaunchState(txtContent, {
      bookId: BOOK_TXT.id,
      field: 'body',
      sourceId: 's1',
      locator: createTxtLocator(alphaOffset, TXT_TEXT.length),
      matchLength: 5,
      matchedText: 'alpha',
      snippetText: 'Alpha',
    })
    expect(validBody.anchor).toBe(alphaOffset)
    expect(validBody.notice).toBeNull()
    expect(validBody.panel).toBeNull()

    const badBody = resolveReaderLaunchState(txtContent, {
      bookId: BOOK_TXT.id,
      field: 'body',
      sourceId: 's2',
      locator: createTxtLocator(alphaOffset, TXT_TEXT.length),
      matchLength: 5,
      matchedText: 'beta!',
      snippetText: 'beta!',
    })
    expect(badBody.anchor).toBe(BOOK_TXT.progress.anchorOffset)
    expect(badBody.readingPercentage).toBe(BOOK_TXT.progress.percentage)
    expect(badBody.notice).toBe('该搜索结果对应的正文位置已失效，已为你打开书籍。')

    const orphanNote = resolveReaderLaunchState(txtContent, {
      bookId: BOOK_TXT.id,
      field: 'note',
      sourceId: 'orphan:n1',
      locator: createTxtLocator(999, 1000),
      matchLength: 2,
      matchedText: '笔记',
      snippetText: '笔记',
    })
    expect(orphanNote.anchor).toBe(BOOK_TXT.progress.anchorOffset)
    expect(orphanNote.panel).toBe('annotations')
    expect(orphanNote.annotationTarget).toEqual({ offset: 0, matchedText: '笔记', orphaned: true })
  })

  it('resolveReaderLaunchState 覆盖 EPUB 与 PDF 默认回退及目标覆盖', () => {
    const epubNoteOutOfBounds: ReaderLaunchTarget = {
      bookId: BOOK_EPUB.id,
      field: 'note',
      sourceId: 'note-1',
      locator: createEpubLocator('epubcfi(/6/99!/4)', 9),
      matchLength: 2,
      matchedText: '批注',
      snippetText: '批注',
    }
    const resolvedEpub = resolveReaderLaunchState(EPUB_CONTENT, epubNoteOutOfBounds)
    expect(resolvedEpub.epub?.locator).toEqual(BOOK_EPUB.progress.locator)
    expect(resolvedEpub.panel).toBe('annotations')
    expect(resolvedEpub.annotationTarget).toEqual({ offset: 0, matchedText: '批注', orphaned: true })

    const epubWithoutSaved = resolveReaderLaunchState({
      ...EPUB_CONTENT,
      book: { ...BOOK_EPUB, progress: { anchorOffset: 0, percentage: 0, updatedAt: null } },
    }, null)
    expect(epubWithoutSaved.epub?.locator).toEqual(createEpubLocator('epubcfi(/6/2!/4)', 0))

    const pdfFallback = resolveReaderLaunchState({
      ...PDF_CONTENT,
      book: { ...BOOK_PDF, progress: { anchorOffset: 0, percentage: 0, updatedAt: null } },
    }, null)
    expect(pdfFallback.pdf?.locator).toEqual(createPdfLocator(0))
  })

  it('verifyReaderSearchHit 与三格式标注/书签定位校验严格拒绝越界、孤立和摘录失配', () => {
    const txtContent: BookContent = { book: BOOK_TXT, text: TXT_TEXT }
    const alphaOffset = TXT_TEXT.indexOf('Alpha')
    const txtHit: SearchHit = {
      id: 'hit-1',
      bookId: BOOK_TXT.id,
      field: 'body',
      sourceId: 'h1',
      locator: createTxtLocator(alphaOffset, TXT_TEXT.length),
      matchOffset: alphaOffset,
      matchLength: 5,
      snippet: { text: 'Alpha', highlight: { start: 0, end: 5 } },
    }
    expect(verifyReaderSearchHit(txtContent, txtHit, BOOK_TXT.contentHash, BOOK_TXT.id, BOOK_TXT.contentHash, 'alpha'))
      .toEqual({ kind: 'txt', offset: alphaOffset })
    expect(verifyReaderSearchHit(txtContent, txtHit, 'wrong', BOOK_TXT.id, BOOK_TXT.contentHash, 'alpha'))
      .toEqual({ kind: 'mismatch' })

    const epubHit: SearchHit = {
      id: 'hit-2',
      bookId: BOOK_EPUB.id,
      field: 'body',
      sourceId: 'h2',
      locator: createEpubLocator('epubcfi(/6/4!/4)', 1),
      matchOffset: 4,
      matchLength: 5,
      snippet: { text: 'Alpha', highlight: { start: 0, end: 5 } },
    }
    expect(verifyReaderSearchHit(EPUB_CONTENT, epubHit, BOOK_EPUB.contentHash, BOOK_EPUB.id, BOOK_EPUB.contentHash, 'alpha'))
      .toEqual({ kind: 'epub', spineIndex: 1, percentage: 50 })

    const baseRecord: AnnotationRecord = {
      id: 'a1',
      bookId: BOOK_TXT.id,
      kind: 'bookmark',
      start: createTxtLocator(alphaOffset, TXT_TEXT.length, { exact: 'Alpha' }),
      end: null,
      note: null,
      quote: 'Alpha',
      orphaned: false,
      chapterId: null,
      chapterTitle: null,
      createdAt: BOOK_TXT.importedAt,
      updatedAt: BOOK_TXT.importedAt,
    }
    expect(resolveTxtBookmarkOffset(txtContent, baseRecord)).toBe(alphaOffset)
    expect(resolveTxtBookmarkOffset(txtContent, {
      ...baseRecord,
      start: createTxtLocator(alphaOffset, TXT_TEXT.length, { exact: 'WRONG' }),
    })).toBeNull()
    expect(resolveEpubAnnotationLocator(EPUB_CONTENT, {
      ...baseRecord,
      bookId: BOOK_EPUB.id,
      start: createEpubLocator('epubcfi(/6/4!/4)', 1),
    })).toEqual(createEpubLocator('epubcfi(/6/4!/4)', 1))
    expect(resolveEpubAnnotationLocator(EPUB_CONTENT, {
      ...baseRecord,
      bookId: BOOK_EPUB.id,
      start: createEpubLocator('epubcfi(/6/99!/4)', 5),
    })).toBeNull()
    expect(resolvePdfAnnotationLocator(PDF_CONTENT, {
      ...baseRecord,
      bookId: BOOK_PDF.id,
      start: createPdfLocator(9),
    }, 10)).toEqual(createPdfLocator(9))
    expect(resolvePdfAnnotationLocator(PDF_CONTENT, {
      ...baseRecord,
      bookId: BOOK_PDF.id,
      start: createPdfLocator(10),
    }, 10)).toBeNull()
  })
})

describe('ReaderProgressController 单一职责单元测试', () => {
  it('buildProgressUpdateInput 按格式与 pdfOverride 生成正确提交负载', () => {
    const pdfOverride = createPdfLocator(18, { y: 0.2 })
    expect(buildProgressUpdateInput(BOOK_PDF.id, PDF_CONTENT, {
      txtAnchor: 0,
      epubLocator: null,
      epubPercentage: 0,
      pdfLocator: createPdfLocator(2),
      pdfPercentage: 90,
      pdfOverride,
    })).toEqual({ bookId: BOOK_PDF.id, anchorOffset: 0, locator: pdfOverride, percentage: 90 })
  })

  it('合并防抖、立即 flush 清零定时器、丢弃过期回包并保护编码切换窗口', async () => {
    vi.useFakeTimers()
    const persist = vi.fn<(input: unknown) => Promise<Result<Book>>>()
    const onSaved = vi.fn()
    const onError = vi.fn()
    const controller = new ReaderProgressController({ persist, onSaved, onError })

    controller.setActiveBook(BOOK_TXT.id)
    const { isEncodingSwitch } = controller.beginLoad()
    expect(isEncodingSwitch).toBe(false)

    // 未 markLoaded 前 flush 是 no-op
    await controller.flush(BOOK_TXT.id, () => ({ bookId: BOOK_TXT.id, anchorOffset: 0 }))
    expect(persist).not.toHaveBeenCalled()

    controller.markLoaded(BOOK_TXT.id)
    persist.mockResolvedValue({ ok: true, value: BOOK_TXT })

    // scheduleSave 只建一个定时器，立即 flush 清零定时器不再二次触发
    controller.scheduleSave(() => controller.flush(BOOK_TXT.id, () => ({ bookId: BOOK_TXT.id, anchorOffset: 10 })))
    controller.scheduleSave(() => controller.flush(BOOK_TXT.id, () => ({ bookId: BOOK_TXT.id, anchorOffset: 20 })))
    expect(controller.hasPendingTimer()).toBe(true)
    await controller.flush(BOOK_TXT.id, () => ({ bookId: BOOK_TXT.id, anchorOffset: 30 }))
    expect(controller.hasPendingTimer()).toBe(false)
    expect(persist).toHaveBeenCalledTimes(1)
    expect(persist).toHaveBeenLastCalledWith({ bookId: BOOK_TXT.id, anchorOffset: 30 })
    vi.advanceTimersByTime(SAVE_PROGRESS_DELAY_MS * 2)
    expect(persist).toHaveBeenCalledTimes(1)

    // 乱序保存：旧请求晚返回失败时被丢弃
    let resolveOld!: (res: Result<Book>) => void
    let resolveNew!: (res: Result<Book>) => void
    persist
      .mockReturnValueOnce(new Promise(r => { resolveOld = r }))
      .mockReturnValueOnce(new Promise(r => { resolveNew = r }))
    const pOld = controller.flush(BOOK_TXT.id, () => ({ bookId: BOOK_TXT.id, anchorOffset: 40 }))
    const pNew = controller.flush(BOOK_TXT.id, () => ({ bookId: BOOK_TXT.id, anchorOffset: 50 }))
    resolveNew({ ok: true, value: BOOK_TXT })
    await pNew
    resolveOld({ ok: false, error: { code: 'STORAGE_FAILED', message: 'stale' } })
    await pOld
    expect(onError).not.toHaveBeenCalled()

    // 编码切换期间屏蔽 flush；applied=true 时保留标记直到下一次 beginLoad 消费
    await controller.runWithEncodingSwitchGuard(BOOK_TXT.id, async () => {
      await controller.flush(BOOK_TXT.id, () => ({ bookId: BOOK_TXT.id, anchorOffset: 60 }))
      expect(persist).toHaveBeenCalledTimes(3)
      return { applied: true, value: 'ok' }
    })
    expect(controller.beginLoad().isEncodingSwitch).toBe(true)
    expect(controller.beginLoad().isEncodingSwitch).toBe(false)

    // 续读失配保护期间禁止 scheduleSave 与 flush 覆写原记录，解除保护后恢复持久化
    controller.markLoaded(BOOK_TXT.id)
    controller.setProgressHeld(true)
    controller.scheduleSave(() => controller.flush(BOOK_TXT.id, () => ({ bookId: BOOK_TXT.id, anchorOffset: 5 })))
    expect(controller.hasPendingTimer()).toBe(false)
    await controller.flush(BOOK_TXT.id, () => ({ bookId: BOOK_TXT.id, anchorOffset: 5 }))
    expect(persist).toHaveBeenCalledTimes(3)
    controller.setProgressHeld(false)
    await controller.flush(BOOK_TXT.id, () => ({ bookId: BOOK_TXT.id, anchorOffset: 8 }))
    expect(persist).toHaveBeenCalledTimes(4)
    expect(persist).toHaveBeenLastCalledWith({ bookId: BOOK_TXT.id, anchorOffset: 8 })
    controller.dispose()
  })

  it('resolveReaderLaunchState 检测 TXT 偏移越界/摘录失配与 EPUB 章节越界，支持 TXT 摘录唯一重定位', () => {
    // TXT 偏移越界
    const txtOutOfBounds = resolveReaderLaunchState({
      book: { ...BOOK_TXT, progress: { anchorOffset: 999, percentage: 88, updatedAt: null } },
      text: TXT_TEXT,
    }, null)
    expect(txtOutOfBounds.anchor).toBe(0)
    expect(txtOutOfBounds.resumeMismatch).toMatchObject({
      format: 'txt',
      reason: 'offset-out-of-range',
      savedPercentage: 88,
    })

    // TXT 摘录在原偏移不匹配，但全文唯一可重定位时不报失配
    const alphaOffset = TXT_TEXT.indexOf('Alpha')
    const txtRelocated = resolveReaderLaunchState({
      book: {
        ...BOOK_TXT,
        progress: {
          anchorOffset: 0,
          percentage: 0,
          updatedAt: null,
          locator: createTxtLocator(0, TXT_TEXT.length, { exact: 'Alpha' }),
        },
      },
      text: TXT_TEXT,
    }, null)
    expect(txtRelocated.anchor).toBe(alphaOffset)
    expect(txtRelocated.resumeMismatch).toBeNull()

    // TXT 摘录在全文缺失时报失配，不覆写为偏移 0 以外的位置
    const txtQuoteMissing = resolveReaderLaunchState({
      book: {
        ...BOOK_TXT,
        progress: {
          anchorOffset: 4,
          percentage: 16.7,
          updatedAt: null,
          locator: createTxtLocator(4, TXT_TEXT.length, { exact: '不存在的旧句子' }),
        },
      },
      text: TXT_TEXT,
    }, null)
    expect(txtQuoteMissing.anchor).toBe(0)
    expect(txtQuoteMissing.resumeMismatch).toMatchObject({
      format: 'txt',
      reason: 'quote-mismatch',
      savedQuote: '不存在的旧句子',
    })

    // EPUB 章节索引越界时报失配并安全回退第一章展示
    const epubOutOfBounds = resolveReaderLaunchState({
      ...EPUB_CONTENT,
      book: {
        ...BOOK_EPUB,
        progress: {
          anchorOffset: 0,
          percentage: 75,
          updatedAt: null,
          locator: createEpubLocator('epubcfi(/6/20!/4/2)', 9, { exact: '失配章节摘录' }),
        },
      },
    }, null)
    expect(epubOutOfBounds.epub?.locator).toEqual(createEpubLocator('epubcfi(/6/2!/4)', 0))
    expect(epubOutOfBounds.resumeMismatch).toMatchObject({
      format: 'epub',
      reason: 'spine-out-of-range',
      savedPercentage: 75,
      savedQuote: '失配章节摘录',
    })
  })
})
