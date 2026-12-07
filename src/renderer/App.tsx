import { useEffect, useLayoutEffect } from 'react'
import { LibraryPage } from './pages/LibraryPage'
import { ReaderPage } from './pages/ReaderPage'
import { runCloseFlush } from './services/close-coordinator'
import { useAppStore } from './stores/app-store'
import { TaskStatusPanel } from './features/tasks/TaskStatusPanel'

export function App() {
  const page = useAppStore((state) => state.page)
  const themeMode = useAppStore((state) => state.themeMode)
  const initialize = useAppStore((state) => state.initialize)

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

  return (
    <div className="application-frame">
      <div className="application-content">
        {page === 'library' ? <LibraryPage /> : <ReaderPage />}
      </div>
      <TaskStatusPanel />
    </div>
  )
}
