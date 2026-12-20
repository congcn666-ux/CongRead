import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef } from 'react'
import { ThemeDialog } from './components/ThemeDialog'
import { LibraryPage } from './pages/LibraryPage'
import { runCloseFlush } from './services/close-coordinator'
import { useAppStore } from './stores/app-store'
import { TaskStatusPanel } from './features/tasks/TaskStatusPanel'
import { UpdatePromptDialog } from './features/updates/UpdatePrompt'

const ReaderPage = lazy(() => import('./pages/ReaderPage').then((module) => ({ default: module.ReaderPage })))

export function App() {
  const page = useAppStore((state) => state.page)
  const themeMode = useAppStore((state) => state.themeMode)
  const initialize = useAppStore((state) => state.initialize)
  const themeDialog = useRef<HTMLDialogElement>(null)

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

  return (
    <div className="application-frame">
      <div className="application-content">
        <div className="library-shell" hidden={page !== 'library'}>
          <LibraryPage onOpenTheme={openTheme} active={page === 'library'} />
        </div>
        {page === 'reader' && (
          <Suspense fallback={<main className="reader-loading" aria-busy="true">正在打开书籍…</main>}>
            <ReaderPage onOpenTheme={openTheme} />
          </Suspense>
        )}
      </div>
      <TaskStatusPanel />
      <UpdatePromptDialog />
      <ThemeDialog dialogRef={themeDialog} />
    </div>
  )
}
