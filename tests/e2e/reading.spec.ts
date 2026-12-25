import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DEFAULT_READER_SETTINGS } from '../../src/shared/models'

const projectRoot = path.resolve(__dirname, '../..')
const executablePath = require('electron') as unknown as string
const fixturePath = path.join(projectRoot, 'tests', 'fixtures', '长夜样书.txt')

async function launchApp(userDataPath: string): Promise<{ electronApp: ElectronApplication; page: Page }> {
  const electronApp = await electron.launch({
    executablePath,
    args: [projectRoot],
    env: {
      ...process.env,
      CONGREAD_E2E_MODE: '1',
      CONGREAD_E2E_IMPORT_PATH: fixturePath,
      CONGREAD_E2E_USER_DATA: userDataPath,
    },
  })
  const page = await electronApp.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  return { electronApp, page }
}

test('导入、阅读、调整字号并在重启后恢复位置', async ({}, testInfo) => {
  const userDataPath = testInfo.outputPath('user-data')
  let { electronApp, page } = await launchApp(userDataPath)

  await expect(page.getByText('书架还是空的')).toBeVisible()
  const themeButton = page.getByRole('button', { name: '主题', exact: true })
  const themeDialog = page.getByRole('dialog', { name: '阅读主题' })
  const system = themeDialog.getByRole('radio', { name: '跟随系统' })
  const sepia = themeDialog.getByRole('radio', { name: '护眼' })
  await themeButton.press('Enter')
  await expect(system).toBeFocused()
  await system.press('ArrowRight')
  const light = themeDialog.getByRole('radio', { name: '浅色' })
  await expect(light).toBeChecked()
  await expect(themeDialog.getByRole('group', { name: '主题模式' })).not.toHaveAttribute('aria-disabled', 'true')
  await light.press('ArrowRight')
  await expect(sepia).toBeChecked()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'sepia')
  await expect.poll(() => page.evaluate(() => window.congRead.getSettings())).toEqual({
    ok: true, value: { ...DEFAULT_READER_SETTINGS, themeMode: 'sepia' },
  })
  await page.screenshot({ path: testInfo.outputPath('theme-shelf.png') })
  await sepia.press('Escape')
  await expect(themeDialog).toBeHidden()
  await expect(themeButton).toBeFocused()

  await page.getByRole('button', { name: '选择电子书' }).click()
  await expect(page.getByRole('heading', { name: '长夜样书' })).toBeVisible()
  await page.getByRole('button', { name: '打开《长夜样书》' }).click()
  await expect(page.getByRole('heading', { name: '长夜样书' })).toBeVisible()

  await page.getByRole('button', { name: '增大字号' }).click()
  await expect(page.getByText('22')).toBeVisible()
  await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(760, 560))
  await expect.poll(() => page.locator('.reader-toolbar').evaluate((toolbar) => {
    const header = toolbar.getBoundingClientRect()
    const title = toolbar.querySelector('h1')!
    return title.clientWidth > 0 && title.scrollWidth <= title.clientWidth && [...toolbar.querySelectorAll('button')].every((button) => {
      const rect = button.getBoundingClientRect()
      return rect.left >= header.left && rect.right <= header.right
    })
  })).toBe(true)
  await themeButton.press('Enter')
  await expect(sepia).toBeFocused()
  await page.screenshot({ path: testInfo.outputPath('theme-reader-narrow.png') })
  await themeDialog.getByRole('button', { name: '恢复默认' }).press('Enter')
  await expect(system).toBeChecked()
  await expect.poll(() => page.evaluate(() => window.congRead.getSettings())).toEqual({
    ok: true, value: { ...DEFAULT_READER_SETTINGS, fontSize: 22 },
  })
  await themeDialog.getByRole('button', { name: '关闭' }).press('Enter')
  await expect(themeDialog).toBeHidden()
  await expect(themeButton).toBeFocused()
  await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1180, 800))
  await expect.poll(() => page.evaluate(() => window.innerWidth)).toBeGreaterThanOrEqual(1100)
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))

  const reader = page.getByTestId('reader-scroll')
  await expect(reader).toBeVisible()
  expect(await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isFocused())).toBe(false)
  await expect.poll(() => page.evaluate(async () => {
    const books = await window.congRead.listBooks()
    if (!books.ok) return false
    const result = await window.congRead.stats.activity({ bookId: books.value[0]!.id, signal: 'interact', offset: 0 })
    return result.ok && result.value
  })).toBe(true)
  const readingProgress = page.getByRole('progressbar', { name: '阅读进度' })
  await reader.evaluate((element) => {
    element.scrollTop = 900
    element.dispatchEvent(new Event('scroll'))
  })
  await expect.poll(async () => Number(await readingProgress.getAttribute('aria-valuenow'))).toBeGreaterThan(0)

  await expect.poll(async () => {
    await reader.evaluate((element) => {
      element.scrollTop = element.scrollHeight
      element.dispatchEvent(new Event('scroll'))
    })
    return readingProgress.getAttribute('aria-valuenow')
  }).toBe('100')
  await expect(readingProgress).toHaveAttribute('aria-valuenow', '100')
  await expect(page.getByText('100%')).toBeVisible()
  await page.waitForTimeout(1_700)
  const savedScrollTop = await reader.evaluate((element) => element.scrollTop)
  expect(savedScrollTop).toBeGreaterThan(0)

  await page.getByRole('button', { name: /书架/ }).click()
  await expect(page.getByRole('button', { name: '打开《长夜样书》' })
    .getByText('已读 100.0%', { exact: true })).toBeVisible()
  await electronApp.close()

  const db = new DatabaseSync(path.join(userDataPath, 'congread.sqlite'), { readOnly: true })
  try {
    expect(db.prepare('SELECT count(*) AS n FROM reading_sessions').get()).toMatchObject({ n: 0 })
  } finally { db.close() }

  ;({ electronApp, page } = await launchApp(userDataPath))
  await expect(page.getByRole('heading', { name: '长夜样书' })).toBeVisible()
  await page.getByRole('button', { name: '打开《长夜样书》' }).click()
  await expect(page.getByText('22')).toBeVisible()
  await page.waitForTimeout(500)
  expect(await page.getByTestId('reader-scroll').evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
  await electronApp.close()
})
