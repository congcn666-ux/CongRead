import { useCallback, useEffect, useLayoutEffect, useRef } from 'react'
import { ThemeDialog } from './components/ThemeDialog'
import { LibraryPage } from './pages/LibraryPage'
import { ReaderPage } from './pages/ReaderPage'
import { runCloseFlush } from './services/close-coordinator'
import { useAppStore } from './stores/app-store'
import { TaskStatusPanel } from './features/tasks/TaskStatusPanel'
import { UpdatePromptDialog } from './features/updates/UpdatePrompt'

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
        {page === 'library' ? <LibraryPage onOpenTheme={openTheme} /> : <ReaderPage onOpenTheme={openTheme} />}
      </div>
      <TaskStatusPanel />
      <UpdatePromptDialog />
      <ThemeDialog dialogRef={themeDialog} />
    </div>
  )
}
