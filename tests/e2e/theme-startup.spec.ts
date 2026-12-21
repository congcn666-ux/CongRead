import { _electron as electron, expect, test, type Page } from '@playwright/test'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { ThemeMode } from '../../src/shared/models'

const root = path.resolve(__dirname, '../..')
const packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const fixture = path.join(root, 'tests', 'fixtures', '长夜样书.txt')
const labels = { dark: '深色', sepia: '护眼', light: '浅色', system: '跟随系统' }
const palettes = {
  dark: { native: '#15181a', canvas: 'rgb(21, 24, 26)', surface: 'rgb(33, 38, 42)', paper: 'rgb(26, 30, 33)' },
  sepia: { native: '#ebe2ce', canvas: 'rgb(235, 226, 206)', surface: 'rgb(250, 244, 230)', paper: 'rgb(243, 235, 216)' },
  light: { native: '#f4f3ef', canvas: 'rgb(244, 243, 239)', surface: 'rgb(255, 255, 255)', paper: 'rgb(251, 250, 246)' },
}

function launch(data: string, colorScheme: 'light' | 'dark' | null = null) {
  return electron.launch({
    executablePath: packaged ? path.join(root, `out/CongRead-win32-${process.arch}/CongRead.exe`) : require('electron'),
    args: packaged ? [] : [root], colorScheme,
    env: { ...process.env, CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: data, CONGREAD_E2E_IMPORT_PATH: fixture },
  })
}

async function selectTheme(page: Page, mode: ThemeMode) {
  const radio = page.getByRole('radio', { name: labels[mode] })
  await radio.press('Space')
  await expect(radio).toBeChecked()
  await expect(page.getByRole('group', { name: '主题模式' })).not.toHaveAttribute('aria-disabled', 'true')
  await expect.poll(() => page.evaluate(() => window.congRead.getSettings())).toMatchObject({ ok: true, value: { themeMode: mode } })
}

interface Frame {
  time: number
  theme: string | null
  canvas: string
  shelf: boolean
}
declare global { interface Window { startupFrames: Frame[] } }

function observeColdPaint() {
  const frames = window.startupFrames = [] as Frame[]
  function sample() {
    const root = document.documentElement
    const shelf = document.querySelector('.library-page') !== null
    const time = performance.now()
    if (root) frames.push({ time, theme: root.dataset.theme ?? null,
      canvas: getComputedStyle(root).backgroundColor, shelf })
    const fcp = performance.getEntriesByName('first-contentful-paint')[0]
    const last = frames.at(-1)
    // Wait until a sampled frame reaches FCP; PaintTiming timestamps may be coarsened ahead of rAF's performance.now().
    if (!(shelf && fcp && last && last.time >= fcp.startTime)) requestAnimationFrame(sample)
  }
  requestAnimationFrame(sample)
}

async function openObserved(data: string, colorScheme: 'light' | 'dark' | null) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const app = await launch(data, colorScheme)
    try {
      await app.context().addInitScript(observeColdPaint)
      const page = await app.firstWindow()
      await expect(page.getByRole('heading', { name: '书架还是空的' })).toBeVisible()
      if (await page.evaluate(() => Array.isArray(window.startupFrames))) return { app, page }
    } catch (error) {
      await app.close()
      throw error
    }
    await app.close()
  }
  throw new Error('Cold-paint init script missed initial document load')
}

for (const mode of ['dark', 'sepia', 'light', 'system'] as const) {
  test(`在设置中保存${labels[mode]}，冷重启首屏与主要界面持续使用正确配色`, async ({}, info) => {
    test.setTimeout(60_000)
    const data = info.outputPath('data')
    const first = await launch(data)
    try {
      const page = await first.firstWindow()
      await expect(page.getByRole('button', { name: '主题', exact: true })).toBeEnabled()
      await page.getByRole('button', { name: '主题', exact: true }).press('Enter')
      if (mode === 'system') await selectTheme(page, 'sepia')
      await selectTheme(page, mode)
    } finally { await first.close() }

    // Use an opposing media preference for fixed themes, and the real OS preference for system.
    const { app: reopened, page } = await openObserved(data, mode === 'system' ? null : mode === 'dark' ? 'light' : 'dark')
    try {
      const native = await reopened.evaluate(({ app, BrowserWindow, nativeTheme }) => ({
        canvas: BrowserWindow.getAllWindows()[0].getBackgroundColor().toLowerCase(),
        dark: nativeTheme.shouldUseDarkColors, packaged: app.isPackaged, asar: app.getAppPath().endsWith('app.asar'),
      }))
      const resolved = mode === 'system' ? (native.dark ? 'dark' : 'light') : mode
      const palette = palettes[resolved]
      await page.waitForFunction(() => window.startupFrames?.some((frame) => frame.shelf) &&
        window.startupFrames.at(-1)!.time >= (performance.getEntriesByName('first-contentful-paint')[0]?.startTime ?? Infinity))
      const cold = await page.evaluate(() => ({ frames: window.startupFrames,
        paints: performance.getEntriesByType('paint').map(({ name, startTime }) => ({ name, startTime })) }))
      await writeFile(info.outputPath('theme-cold-start.json'), JSON.stringify({ mode, resolved, native, ...cold }, null, 2))
      expect(native).toMatchObject({ canvas: palette.native, packaged, asar: packaged })
      expect(cold.paints.map(({ name }) => name)).toContain('first-contentful-paint')
      for (const frame of cold.frames) {
        // Before CSS, a transparent empty document shows the native window canvas.
        if (!frame.shelf && frame.canvas === 'rgba(0, 0, 0, 0)') continue
        expect(frame.canvas, JSON.stringify(frame)).toBe(palette.canvas)
        if (frame.shelf) expect(frame.theme).toBe(resolved)
      }

      await page.getByRole('button', { name: '主题', exact: true }).press('Enter')
      const dialog = page.getByRole('dialog', { name: '阅读主题' })
      await expect(dialog.getByRole('radio', { name: labels[mode] })).toBeFocused()
      await expect(dialog).toHaveCSS('background-color', palette.surface)
      await page.screenshot({ path: info.outputPath('shelf-dialog.png') })
      await dialog.getByRole('button', { name: '关闭' }).press('Enter')
      await page.getByRole('button', { name: '选择电子书' }).press('Enter')
      await expect(page.getByRole('region', { name: '后台任务' })).toHaveCSS('background-color', palette.surface)
      await page.getByRole('button', { name: '打开《长夜样书》' }).press('Enter')
      await expect(page.locator('.reader-page')).toHaveCSS('background-color', palette.paper)
      for (const [button, panel] of [['目录', '#book-chapters'], ['搜索', '#book-search'], ['书签', '#book-bookmarks']]) {
        await page.getByRole('button', { name: button, exact: true }).press('Enter')
        await expect(page.locator(panel)).toHaveCSS('background-color', palette.surface)
      }
      await page.screenshot({ path: info.outputPath('reader-bookmarks.png') })
      for (const scheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: scheme })
        const active = mode === 'system' ? scheme : mode
        await expect(page.locator('html')).toHaveAttribute('data-theme', active)
        await expect(page.locator('#book-bookmarks')).toHaveCSS('background-color', palettes[active].surface)
      }
      await expect.poll(() => page.evaluate(() => window.congRead.getSettings())).toMatchObject({ ok: true, value: { themeMode: mode } })
    } finally { await reopened.close() }
  })
}
