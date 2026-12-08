import { create } from 'zustand'
import type { Book, ThemeMode } from '../../shared/models'
import { DEFAULT_FONT_SIZE, DEFAULT_THEME_MODE, isThemeMode, sortBooksByRecent } from '../../shared/models'

type Page = 'library' | 'reader'

interface AppState {
  page: Page
  books: Book[]
  selectedBookId: string | null
  fontSize: number
  themeMode: ThemeMode
  savingTheme: boolean
  loading: boolean
  error: string | null
  initialize(): Promise<void>
  importBook(): Promise<void>
  openBook(bookId: string): void
  returnToLibrary(): Promise<void>
  deleteBook(bookId: string): Promise<void>
  setFontSize(fontSize: number): Promise<void>
  setThemeMode(themeMode: ThemeMode): Promise<string | null>
  updateBook(book: Book): void
  setError(message: string | null): void
}

const startupTheme = document.documentElement.dataset.theme

export const useAppStore = create<AppState>((set, get) => ({
  page: 'library',
  books: [],
  selectedBookId: null,
  fontSize: DEFAULT_FONT_SIZE,
  themeMode: isThemeMode(startupTheme) ? startupTheme : DEFAULT_THEME_MODE,
  savingTheme: false,
  loading: true,
  error: null,

  async initialize() {
    set({ loading: true, error: null })
    const [booksResult, settingsResult] = await Promise.all([
      window.congRead.listBooks(),
      window.congRead.getSettings(),
    ])
    set({
      loading: false,
      books: booksResult.ok ? sortBooksByRecent(booksResult.value) : [],
      fontSize: settingsResult.ok ? settingsResult.value.fontSize : DEFAULT_FONT_SIZE,
      themeMode: settingsResult.ok ? settingsResult.value.themeMode : DEFAULT_THEME_MODE,
      error: !booksResult.ok
        ? booksResult.error.message
        : !settingsResult.ok
          ? settingsResult.error.message
          : null,
    })
  },

  async importBook() {
    set({ loading: true, error: null })
    const result = await window.congRead.chooseAndImportBook()
    if (!result.ok) {
      set({ loading: false, error: result.error.message })
      return
    }
    if (result.value === null) {
      set({ loading: false })
      return
    }
    const books = sortBooksByRecent([result.value, ...get().books])
    set({ loading: false, books })
  },

  openBook(bookId) {
    set({ page: 'reader', selectedBookId: bookId, error: null })
  },

  async returnToLibrary() {
    const result = await window.congRead.listBooks()
    set({
      page: 'library',
      selectedBookId: null,
      books: result.ok ? sortBooksByRecent(result.value) : get().books,
      error: result.ok ? null : result.error.message,
    })
  },

  async deleteBook(bookId) {
    set({ error: null })
    const result = await window.congRead.deleteBook(bookId)
    if (!result.ok) {
      set({ error: result.error.message })
      return
    }
    set({ books: get().books.filter((book) => book.id !== bookId) })
  },

  async setFontSize(fontSize) {
    const previous = get().fontSize
    set({ fontSize, error: null })
    const result = await window.congRead.updateSettings({ fontSize })
    if (!result.ok) {
      set({ fontSize: previous, error: result.error.message })
      return
    }
    set({ fontSize: result.value.fontSize })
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

  updateBook(book) {
    set({ books: sortBooksByRecent(get().books.map((item) => (item.id === book.id ? book : item))) })
  },

  setError(error) {
    set({ error })
  },
}))

