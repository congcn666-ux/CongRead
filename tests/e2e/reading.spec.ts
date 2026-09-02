import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import path from 'node:path'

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
  await page.getByRole('button', { name: '选择 TXT 文件' }).click()
  await expect(page.getByRole('heading', { name: '长夜样书' })).toBeVisible()
  await page.getByRole('button', { name: '打开《长夜样书》' }).click()
  await expect(page.getByRole('heading', { name: '长夜样书' })).toBeVisible()

  await page.getByRole('button', { name: '增大字号' }).click()
  await expect(page.getByText('22')).toBeVisible()
  const reader = page.getByTestId('reader-scroll')
  const readingProgress = page.getByRole('progressbar', { name: '阅读进度' })
  await reader.evaluate((element) => {
    element.scrollTop = 900
    element.dispatchEvent(new Event('scroll'))
  })
  await expect.poll(async () => Number(await readingProgress.getAttribute('aria-valuenow'))).toBeGreaterThan(0)

  await reader.evaluate((element) => {
    element.scrollTop = element.scrollHeight
    element.dispatchEvent(new Event('scroll'))
  })
  await expect(readingProgress).toHaveAttribute('aria-valuenow', '100')
  await expect(page.getByText('100%')).toBeVisible()
  await page.waitForTimeout(1_700)
  const savedScrollTop = await reader.evaluate((element) => element.scrollTop)
  expect(savedScrollTop).toBeGreaterThan(0)

  await page.getByRole('button', { name: /书架/ }).click()
  await expect(page.getByText(/已读/)).toBeVisible()
  await electronApp.close()

  ;({ electronApp, page } = await launchApp(userDataPath))
  await expect(page.getByRole('heading', { name: '长夜样书' })).toBeVisible()
  await page.getByRole('button', { name: '打开《长夜样书》' }).click()
  await expect(page.getByText('22')).toBeVisible()
  await page.waitForTimeout(500)
  expect(await page.getByTestId('reader-scroll').evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
  await electronApp.close()
})
