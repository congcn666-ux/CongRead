import { create } from 'zustand'
import type { Book, BookContent, LanguageMode, ReaderSettings, ReadingMode, Result, ThemeMode } from '../../shared/models'
import {
  DEFAULT_LANGUAGE_MODE,
  DEFAULT_READER_SETTINGS,
  DEFAULT_THEME_MODE,
  isLanguageMode,
  isThemeMode,
  sortBooksByRecent,
} from '../../shared/models'
import type { Locator } from '../../shared/locator'
import type { SearchField } from '../../shared/search'
import type { ReaderTypography } from '../../shared/reader-typography'
import type { BookPreferencesOverride } from '../../shared/reader-preferences'

import type { BatchProgress } from '../../shared/ipc-contract'
import type { RestoreBookRequest } from '../../shared/ipc'

export interface ReaderLaunchTarget {
  readonly bookId: string
  readonly field: SearchField
  readonly sourceId: string
  readonly locator: Locator
  readonly matchLength: number
  readonly matchedText: string
  readonly snippetText: string
}

interface Batch {
  id: string
  total: number | null
  items: NonNullable<BatchProgress['item']>[]
  cancelling: boolean
  finished: boolean
}

type Page = 'library' | 'reader'
type ReaderReturn = 'library' | 'search'

interface AppState extends ReaderSettings {
  page: Page
  books: Book[]
  selectedBookId: string | null
  readerReturn: ReaderReturn
  shelfFocusBookId: string | null
  preloadedContent: BookContent | null
  launchTarget: ReaderLaunchTarget | null
  savingTheme: boolean
  savingReadingMode: boolean
  savingLanguage: boolean
  bookPreferences: Record<string, BookPreferencesOverride | null>
  loading: boolean
  error: string | null
  initialize(): Promise<void>
  loadBookPreferences(bookId: string): Promise<BookPreferencesOverride | null>
  saveBookPreferences(bookId: string, patch: BookPreferencesOverride | null): Promise<string | null>
  batch: Batch | null
  importBook(source?: 'folder' | 'drop' | 'sample' | { retryBatchId: string }): Promise<void>
  cancelBatch(): Promise<void>
  dismissBatch(): void
  openBook(bookId: string): void
  openBookWithTarget(content: BookContent, target: ReaderLaunchTarget): void
  consumePreloadedBook(bookId: string): { content: BookContent | null; target: ReaderLaunchTarget | null }
  returnToLibrary(): Promise<void>
  deleteBook(bookId: string): Promise<RestoreBookRequest | undefined>
  setFontSize(fontSize: number): Promise<void>
  saveTypography(update: Partial<ReaderTypography>): Promise<string | null>
  setThemeMode(themeMode: ThemeMode): Promise<string | null>
  setReadingMode(readingMode: ReadingMode): Promise<string | null>
  setLanguage(language: LanguageMode): Promise<string | null>
  updateBook(book: Book): void
  setError(message: string | null): void
}

const startupTheme = typeof document !== 'undefined' ? document.documentElement.dataset.theme : undefined
const startupLanguage = typeof document !== 'undefined' ? document.documentElement.dataset.language : undefined
type TypographySave = { fontSize: number; error: string | null }
let pendingTypographySave: Promise<TypographySave> | null = null

async function queueTypographySave(
  currentFontSize: number,
  update: Partial<ReaderTypography>,
  fallbackMessage: string,
  apply: (saved: TypographySave, isLast: boolean) => void,
): Promise<string | null> {
  const previous = pendingTypographySave ?? Promise.resolve({ fontSize: currentFontSize, error: null })
  const save: Promise<TypographySave> = previous.then(async (confirmed) => {
    const result: Result<ReaderSettings> = await window.congRead.updateSettings(update).catch(() => ({
      ok: false, error: { code: 'STORAGE_FAILED', message: fallbackMessage },
    }))
    const next = {
      fontSize: result.ok && update.fontSize !== undefined ? result.value.fontSize : confirmed.fontSize,
      error: result.ok ? null : result.error.message,
    }
    apply(next, pendingTypographySave === save)
    return next
  })
  pendingTypographySave = save
  const { error } = await save
  if (pendingTypographySave === save) pendingTypographySave = null
  return error
}

export const useAppStore = create<AppState>((set, get) => ({
  page: 'library',
  books: [],
  selectedBookId: null,
  readerReturn: 'library',
  shelfFocusBookId: null,
  preloadedContent: null,
  launchTarget: null,
  ...DEFAULT_READER_SETTINGS,
  themeMode: isThemeMode(startupTheme) ? startupTheme : DEFAULT_THEME_MODE,
  language: isLanguageMode(startupLanguage) ? startupLanguage : DEFAULT_LANGUAGE_MODE,
  savingTheme: false,
  savingReadingMode: false,
  savingLanguage: false,
  bookPreferences: {},
  loading: true,
  error: null,

  async loadBookPreferences(bookId) {
    if (!window.congRead.getBookPreferences) return null
    try {
      const result = await window.congRead.getBookPreferences(bookId)
      if (!result.ok) return get().bookPreferences[bookId] ?? null
      set({ bookPreferences: { ...get().bookPreferences, [bookId]: result.value } })
      return result.value
    } catch {
      return get().bookPreferences[bookId] ?? null
    }
  },

  async saveBookPreferences(bookId, patch) {
    if (!window.congRead.updateBookPreferences) return '单书阅读偏好保存失败，请重试。'
    set({ savingReadingMode: patch === null || patch.readingMode !== undefined ? true : get().savingReadingMode })
    try {
      const result = await window.congRead.updateBookPreferences(bookId, patch)
      if (!result.ok) {
        set({ savingReadingMode: false })
        return result.error.message
      }
      set({
        bookPreferences: { ...get().bookPreferences, [bookId]: result.value },
        savingReadingMode: false,
      })
      return null
    } catch {
      set({ savingReadingMode: false })
      return '单书阅读偏好保存失败，请重试。'
    }
  },

  async initialize() {
    set({ loading: true, error: null })
    const [booksResult, settingsResult] = await Promise.all([
      window.congRead.listBooks(),
      window.congRead.getSettings(),
    ])
    set({
      loading: false,
      books: booksResult.ok ? sortBooksByRecent(booksResult.value) : [],
      ...(settingsResult.ok ? settingsResult.value : DEFAULT_READER_SETTINGS),
      error: !booksResult.ok
        ? booksResult.error.message
        : !settingsResult.ok
          ? settingsResult.error.message
          : null,
    })
  },

  batch: null,
  dismissBatch() { set({ batch: null }) },
  async cancelBatch() {
    const batch = get().batch
    if (!batch || batch.finished || batch.cancelling) return
    set({ batch: { ...batch, cancelling: true } })
    const result = await window.congRead.cancelBatch(batch.id)
    if (!result.ok) set({ error: result.error.message })
  },
  async importBook(source) {
    if (get().loading) return
    set({ loading: true, error: null, batch: null })
    const unsubscribe = window.congRead.onBatchProgress(({ id, total, item }) => {
      const previous = get().batch
      const items = previous?.items ?? []
      set({ batch: { id, total, items: item ? [...items, item] : items,
        cancelling: previous?.cancelling ?? false, finished: false } })
    })
    const result = await window.congRead.chooseAndImportBook(source).finally(unsubscribe)
    const batch = get().batch
    // The invoke reply may arrive before the last asynchronous progress event.
    if (result.ok && Array.isArray(result.value)) {
      const items = result.value.map((item, index) => ({
        index, name: item.name, code: item.ok ? null : item.error.code,
      }))
      set({ batch: { id: result.value[0]?.batchId ?? batch?.id ?? '', items, total: items.length,
        cancelling: false, finished: true } })
    } else if (batch) set({ batch: { ...batch, finished: true } })
    if (!result.ok) {
      const error = source === 'sample' && result.error.code === 'DUPLICATE_BOOK'
        ? '已有这本示例书，请从回收站恢复《过桥的风》。'
        : result.error.message
      set({ loading: false, error })
      return
    }
    if (result.value === null) {
      set({ loading: false })
      return
    }
    const items = Array.isArray(result.value) ? result.value : [{ ok: true as const, value: result.value }]
    const added = items.flatMap(item => item.ok ? [item.value] : [])
    set({
      loading: false,
      books: sortBooksByRecent([...added, ...get().books]),
      shelfFocusBookId: added[0]?.id ?? get().shelfFocusBookId,
    })
  },

  openBook(bookId) {
    set({ page: 'reader', selectedBookId: bookId, readerReturn: 'library', preloadedContent: null, launchTarget: null, error: null })
  },

  openBookWithTarget(content, target) {
    set({
      page: 'reader',
      selectedBookId: content.book.id,
      readerReturn: 'search',
      preloadedContent: content,
      launchTarget: target,
      error: null,
    })
  },

  consumePreloadedBook(bookId) {
    const { preloadedContent, launchTarget } = get()
    const content = preloadedContent?.book.id === bookId ? preloadedContent : null
    const target = launchTarget?.bookId === bookId ? launchTarget : null
    if (preloadedContent !== null || launchTarget !== null) {
      set({ preloadedContent: null, launchTarget: null })
    }
    return { content, target }
  },

  async returnToLibrary() {
    const result = await window.congRead.listBooks()
    const returningFrom = get().selectedBookId
    set({
      page: 'library',
      selectedBookId: null,
      preloadedContent: null,
      launchTarget: null,
      shelfFocusBookId: get().readerReturn === 'library' ? returningFrom : get().shelfFocusBookId,
      books: result.ok ? sortBooksByRecent(result.value) : get().books,
      error: result.ok ? null : result.error.message,
    })
  },

  async deleteBook(bookId) {
    set({ error: null })
    const result = await window.congRead.deleteBook(bookId).catch(() => null)
    if (!result) {
      set({ error: '无法删除书籍，请稍后重试。' })
      return
    }
    if (!result.ok) {
      set({ error: result.error.message })
      return
    }
    set({ books: get().books.filter((book) => book.id !== bookId) })
    return result.value === true ? undefined : result.value
  },

  async setFontSize(fontSize) {
    const previous = get().fontSize
    set({ fontSize, error: null })
    await queueTypographySave(previous, { fontSize }, '字号保存失败，请重试。', (saved, isLast) => {
      if (isLast) set(saved)
    })
  },

  saveTypography(update) {
    return queueTypographySave(get().fontSize, update, '排版保存失败，请重试。', (saved, isLast) => {
      const { fontSize, ...otherFields } = update
      if (saved.error === null || isLast) set({
        ...(saved.error === null ? otherFields : {}),
        ...(isLast ? { fontSize: saved.fontSize } : {}),
      })
    })
  },

  async setThemeMode(themeMode) {
    const { themeMode: previous, savingTheme } = get()
    if (savingTheme || themeMode === previous) return null
    set({ themeMode, savingTheme: true })

    let error: string | null = null
    try {
      const result = await window.congRead.updateSettings({ themeMode })
      if (!result.ok) error = result.error.message
    } catch {
      error = '主题保存失败，请重试。'
    }
    set({ themeMode: error === null ? themeMode : previous, savingTheme: false })
    return error
  },

  async setReadingMode(readingMode) {
    const { readingMode: previous, savingReadingMode } = get()
    if (savingReadingMode || readingMode === previous) return null
    set({ readingMode, savingReadingMode: true })

    let error: string | null = null
    try {
      const result = await window.congRead.updateSettings({ readingMode })
      if (!result.ok) error = result.error.message
    } catch {
      error = '阅读模式保存失败，请重试。'
    }
    set({ readingMode: error === null ? readingMode : previous, savingReadingMode: false })
    return error
  },

  async setLanguage(language) {
    const { language: previous, savingLanguage } = get()
    if (savingLanguage || language === previous) return null
    set({ language, savingLanguage: true })

    let error: string | null = null
    try {
      const result = await window.congRead.updateSettings({ language })
      if (!result.ok) error = result.error.message
    } catch {
      error = '语言设置保存失败，请重试。'
    }
    set({ language: error === null ? language : previous, savingLanguage: false })
    return error
  },

  updateBook(book) {
    set({ books: sortBooksByRecent(get().books.map((item) => (item.id === book.id ? book : item))) })
  },

  setError(error) {
    set({ error })
  },
}))

