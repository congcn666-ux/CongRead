import { _electron as electron, expect, test } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import path from 'node:path'

const electronPath = require('electron') as string
const samplePath = path.resolve('tests/fixtures/长夜样书.txt')

function launchWithLocale(userDataPath: string, systemLocale: string, importPath = samplePath) {
  return electron.launch({
    executablePath: electronPath,
    args: ['--force-color-profile=srgb', '.'],
    env: {
      ...process.env,
      CONGREAD_E2E_MODE: '1',
      CONGREAD_E2E_USER_DATA: userDataPath,
      CONGREAD_E2E_IMPORT_PATH: importPath,
      CONGREAD_SYSTEM_LOCALE: systemLocale,
    },
  })
}

test('英文系统环境下默认显示英文界面，导入与阅读全流程均为英文且宽窄窗无溢出', async ({}, testInfo) => {
  const userDataPath = testInfo.outputPath('en-system-profile')
  const screenshotDir = path.resolve('out/i18n-verify')
  mkdirSync(screenshotDir, { recursive: true })

  const app = await launchWithLocale(userDataPath, 'en-US')
  try {
    const page = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1180, 800))

    await expect(page.getByRole('heading', { name: 'Your library is empty' })).toBeVisible()
    await expect.poll(() => page.evaluate(() => document.documentElement.lang)).toBe('en')
    await expect(page.getByRole('button', { name: 'Language' })).toBeVisible()

    // Import book in English UI
    await page.getByRole('button', { name: 'Choose Ebooks' }).click()
    await expect(page.getByRole('heading', { name: 'My Library' })).toBeVisible({ timeout: 15_000 })
    await expect(page.getByRole('button', { name: 'Open "长夜样书"' })).toBeVisible()
    await page.screenshot({ path: path.join(screenshotDir, 'shelf-en-1180.png') })

    // Verify no horizontal overflow at 760px narrow width in English
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(760, 560))
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true)
    await page.screenshot({ path: path.join(screenshotDir, 'shelf-en-760.png') })

    // Open book and check English reader workspace & typography panel
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1180, 800))
    await page.getByRole('button', { name: 'Open "长夜样书"' }).click()
    await expect(page.getByRole('button', { name: 'Contents' })).toBeVisible({ timeout: 15_000 })
    await expect(page.getByRole('button', { name: 'Type' })).toBeVisible()
    await page.getByRole('button', { name: 'Type' }).click()
    await expect(page.getByRole('heading', { name: 'Typography' })).toBeVisible()
    await page.screenshot({ path: path.join(screenshotDir, 'reader-en-1180.png') })
  } finally {
    await app.close()
  }
})

test('中文系统默认中文，设置里切换中英文立即生效并跨冷重启持久化', async ({}, testInfo) => {
  const userDataPath = testInfo.outputPath('zh-switch-profile')
  const screenshotDir = path.resolve('out/i18n-verify')
  mkdirSync(screenshotDir, { recursive: true })

  // 1. Start on Chinese system -> default Chinese
  const first = await launchWithLocale(userDataPath, 'zh-CN')
  try {
    const page = await first.firstWindow()
    await first.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1180, 800))
    await expect(page.getByRole('heading', { name: '书架还是空的' })).toBeVisible()
    await expect.poll(() => page.evaluate(() => document.documentElement.lang)).toBe('zh-CN')

    // Open Language settings and switch to English
    await page.getByRole('button', { name: '语言' }).click()
    const langDialog = page.getByRole('dialog', { name: '界面语言' })
    await expect(langDialog).toBeVisible()
    await expect(langDialog.getByText('当前系统：简体中文')).toBeVisible()
    await page.screenshot({ path: path.join(screenshotDir, 'language-dialog-zh.png') })

    await langDialog.getByRole('radio', { name: /English/ }).click()
    await expect(page.getByRole('heading', { name: 'Your library is empty' })).toBeVisible()
    await expect.poll(() => page.evaluate(() => document.documentElement.lang)).toBe('en')
    await page.screenshot({ path: path.join(screenshotDir, 'language-dialog-en.png') })
    await page.getByRole('dialog', { name: 'Language' }).getByRole('button', { name: 'Close' }).click()
  } finally {
    await first.close()
  }

  // 2. Cold restart still on zh-CN OS -> must persist English immediately without flashing back to Chinese
  const second = await launchWithLocale(userDataPath, 'zh-CN')
  try {
    const page = await second.firstWindow()
    await expect(page.getByRole('heading', { name: 'Your library is empty' })).toBeVisible()
    await expect.poll(() => page.evaluate(() => document.documentElement.lang)).toBe('en')

    // Switch back to Follow system via Reset -> immediately Chinese again
    await page.getByRole('button', { name: 'Language' }).click()
    const langDialog = page.getByRole('dialog', { name: 'Language' })
    await expect(langDialog.getByRole('radio', { name: /English/ })).toBeChecked()
    await langDialog.getByRole('button', { name: 'Reset' }).click()
    await expect(page.getByRole('heading', { name: '书架还是空的' })).toBeVisible()
    await expect.poll(() => page.evaluate(() => document.documentElement.lang)).toBe('zh-CN')
  } finally {
    await second.close()
  }
})
