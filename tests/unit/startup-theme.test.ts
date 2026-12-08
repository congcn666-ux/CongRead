import { afterEach, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ contextBridge: { exposeInMainWorld: vi.fn() }, ipcRenderer: {} }))

const argv = process.argv
afterEach(() => {
  process.argv = argv
  delete document.documentElement.dataset.theme
})

it.each(['light', 'dark', 'sepia', 'system', 'unknown'])('启动参数 %s 在 React 初始化前选择配色', async (value) => {
  vi.resetModules()
  process.argv = [...argv, '--congread-theme=' + value]
  const root = document.documentElement
  // Exercise document-start timing before the parser creates <html>.
  root.remove()
  try {
    await import('../../src/preload')
  } finally {
    document.append(root)
  }
  await Promise.resolve()
  const expected = ['light', 'dark', 'sepia'].includes(value) ? value : undefined
  expect(root.dataset.theme).toBe(expected)
  const { useAppStore } = await import('../../src/renderer/stores/app-store')
  expect(useAppStore.getState().themeMode).toBe(expected ?? 'system')
})
