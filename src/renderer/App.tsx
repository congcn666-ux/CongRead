import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef } from 'react'
import { LanguageDialog } from './components/LanguageDialog'
import { ThemeDialog } from './components/ThemeDialog'
import { useLocale, useTr } from './i18n'
import { LibraryPage } from './pages/LibraryPage'
import { runCloseFlush } from './services/close-coordinator'
import { useAppStore } from './stores/app-store'
import { TaskStatusPanel } from './features/tasks/TaskStatusPanel'
import { UpdatePromptDialog } from './features/updates/UpdatePrompt'

const ReaderPage = lazy(() => import('./pages/ReaderPage').then((module) => ({ default: module.ReaderPage })))

export function App() {
  const page = useAppStore((state) => state.page)
  const themeMode = useAppStore((state) => state.themeMode)
  const language = useAppStore((state) => state.language)
  const initialize = useAppStore((state) => state.initialize)
  const locale = useLocale()
  const tr = useTr()
  const themeDialog = useRef<HTMLDialogElement>(null)
  const languageDialog = useRef<HTMLDialogElement>(null)

  useLayoutEffect(() => {
    const root = document.documentElement
    const clearTheme = () => { delete root.dataset.theme }
    if (themeMode !== 'system') {
      root.dataset.theme = themeMode
      return clearTheme
    }

    const preference = window.matchMedia('(prefers-color-scheme: dark)')
    const applySystemTheme = () => { root.dataset.theme = preference.matches ? 'dark' : 'light' }
    applySystemTheme()
    preference.addEventListener('change', applySystemTheme)
    return () => {
      preference.removeEventListener('change', applySystemTheme)
      clearTheme()
    }
  }, [themeMode])

  useLayoutEffect(() => {
    const root = document.documentElement
    root.dataset.language = language
    root.lang = locale
  }, [language, locale])

  useEffect(() => {
    void initialize()
  }, [initialize])

  useEffect(() => window.congRead.onBeforeClose(() => {
    void runCloseFlush().finally(() => window.congRead.confirmClose())
  }), [])

  const openTheme = useCallback(() => {
    const dialog = themeDialog.current
    dialog?.showModal()
    dialog?.querySelector<HTMLInputElement>('input:checked')?.focus()
  }, [])

  const openLanguage = useCallback(() => {
    const dialog = languageDialog.current
    dialog?.showModal()
    dialog?.querySelector<HTMLInputElement>('input:checked')?.focus()
  }, [])

  return (
    <div className="application-frame">
      <div className="application-content">
        <div className="library-shell" hidden={page !== 'library'}>
          <LibraryPage onOpenTheme={openTheme} onOpenLanguage={openLanguage} active={page === 'library'} />
        </div>
        {page === 'reader' && (
          <Suspense fallback={<main className="reader-loading" aria-busy="true">{tr('正在打开书籍…', 'Opening book…')}</main>}>
            <ReaderPage onOpenTheme={openTheme} />
          </Suspense>
        )}
      </div>
      <TaskStatusPanel />
      <UpdatePromptDialog />
      <ThemeDialog dialogRef={themeDialog} onOpenLanguage={openLanguage} />
      <LanguageDialog dialogRef={languageDialog} />
    </div>
  )
}
