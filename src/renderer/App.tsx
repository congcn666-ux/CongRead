import { useEffect } from 'react'
import { LibraryPage } from './pages/LibraryPage'
import { ReaderPage } from './pages/ReaderPage'
import { runCloseFlush } from './services/close-coordinator'
import { useAppStore } from './stores/app-store'

export function App() {
  const page = useAppStore((state) => state.page)
  const initialize = useAppStore((state) => state.initialize)

  useEffect(() => {
    void initialize()
  }, [initialize])

  useEffect(() => window.congRead.onBeforeClose(() => {
    void runCloseFlush().finally(() => window.congRead.confirmClose())
  }), [])

  return page === 'library' ? <LibraryPage /> : <ReaderPage />
}
