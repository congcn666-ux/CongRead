import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

const root = path.resolve(__dirname, '../..')
const packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string
const earlierTitle = '先读书'
const laterTitle = '后导入'
const marker = '渡口灯火停在第三更'
const opening = '开篇渡口尚未启航'

async function launch(userData: string) {
  return electron.launch({
    executablePath,
    args: packaged ? [] : [root],
    env: { ...process.env, CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: userData, CONGREAD_E2E_IMPORT_PATH: '' },
  })
}

async function firstCardTitle(page: Page) {
  return page.locator('.book-card .book-details h3').first().textContent()
}

async function visibleMarker(page: Page) {
  return page.evaluate((text) => {
    const reader = document.querySelector('[data-testid="reader-scroll"]') as HTMLElement | null
    if (!reader) return { markerVisible: false, openingVisible: false, percentage: 0, scrollTop: 0 }
    const box = reader.getBoundingClientRect()
    const visible = (needle: string) => [...reader.querySelectorAll('.text-block')].some((block) => {
      if (!block.textContent?.includes(needle)) return false
      const rect = block.getBoundingClientRect()
      return rect.bottom > box.top && rect.top < box.bottom
    })
    const progress = document.querySelector('[aria-label="阅读进度"]')
    return {
      markerVisible: visible(text),
      openingVisible: visible('开篇渡口尚未启航'),
      percentage: Number(progress?.getAttribute('aria-valuenow') ?? 0),
      scrollTop: reader.scrollTop,
    }
  }, marker)
}

async function waitForSavedProgress(page: Page, title: string) {
  await expect.poll(async () => {
    const books = await page.evaluate(() => window.congRead.listBooks())
    if (!books.ok) return 0
    return books.value.find((book) => book.title === title)?.progress.percentage ?? 0
  }).toBeGreaterThan(20)
}

test('Q12-01 最近阅读入口直达上次位置', async ({}, info) => {
  test.setTimeout(90_000)
  const data = info.outputPath('data')
  const folder = info.outputPath('books')
  const shots = path.join(root, 'out', 'q12-01')
  await mkdir(data, { recursive: true })
  await mkdir(folder, { recursive: true })
  await mkdir(shots, { recursive: true })

  const padding = '青松翠竹间有清风徐来，山泉叮咚作响。\n\n'.repeat(60)
  const earlier = path.join(folder, `${earlierTitle}.txt`)
  const later = path.join(folder, `${laterTitle}.txt`)
  await writeFile(earlier, `第一章 起航\n\n${opening}。\n\n${padding}${marker}。\n\n${padding}船队驶向辽阔海面。\n`, 'utf8')
  await writeFile(later, `第一章 闲笔\n\n后导入的书只作对照，尚未开始阅读。\n`, 'utf8')

  let app: ElectronApplication = await launch(data)
  try {
    const page = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1180, 800))
    await app.evaluate(({ dialog }, filePaths) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths })) as typeof dialog.showOpenDialog
    }, [earlier, later])
    await page.getByRole('button', { name: '选择电子书' }).click()
    await expect(page.getByText('已导入 2 本，重复 0 本，失败 0 本，取消 0 本。')).toBeVisible({ timeout: 20_000 })
    await page.getByRole('button', { name: '关闭结果' }).click()

    await expect(page.getByLabel('排序依据')).toHaveValue('lastReadAt')
    await page.getByRole('button', { name: `打开《${earlierTitle}》` }).click()
    const reader = page.getByTestId('reader-scroll')
    await expect(reader).toBeVisible()
    await expect(page.getByText(opening)).toBeVisible()
    await page.keyboard.press('Control+f')
    const panel = page.getByRole('region', { name: '书内搜索' })
    await panel.getByLabel('搜索正文', { exact: true }).fill(marker)
    await panel.getByLabel('搜索正文', { exact: true }).press('Enter')
    await expect(panel.getByRole('status', { name: '搜索状态' })).toContainText('共 1 处匹配', { timeout: 15_000 })
    await panel.getByRole('button', { name: '下一项' }).click()
    await expect.poll(async () => (await visibleMarker(page)).markerVisible).toBe(true)
    await page.keyboard.press('Escape')
    await expect(panel).toHaveCount(0)
    await expect(reader).toBeFocused()
    await waitForSavedProgress(page, earlierTitle)
    const saved = await visibleMarker(page)
    expect(saved.percentage).toBeGreaterThan(20)
    expect(saved.openingVisible).toBe(false)

    await page.getByRole('button', { name: /书架/ }).click()
    await expect(page.getByRole('button', { name: `打开《${earlierTitle}》` })).toBeVisible()
    await expect.poll(() => firstCardTitle(page)).toBe(earlierTitle)
    await expect(page.getByRole('button', { name: `打开《${earlierTitle}》` }).getByText(/已读 /)).toBeVisible()
    await page.screenshot({ path: path.join(shots, 'shelf-recent-first-1180.png') })

    await page.getByRole('button', { name: `打开《${earlierTitle}》` }).press('Enter')
    await expect(reader).toBeVisible()
    await expect(reader).toBeFocused()
    await expect.poll(async () => (await visibleMarker(page)).markerVisible).toBe(true)
    const resumed = await visibleMarker(page)
    expect(resumed.openingVisible).toBe(false)
    expect(resumed.percentage).toBeGreaterThan(20)
    expect(Math.abs(resumed.percentage - saved.percentage)).toBeLessThan(5)
    await page.screenshot({ path: path.join(shots, 'reader-resumed-1180.png') })

    await page.getByRole('button', { name: /书架/ }).click()
    await app.close()

    app = await launch(data)
    const restarted = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1180, 800))
    await expect(restarted.getByLabel('排序依据')).toHaveValue('lastReadAt')
    await expect.poll(() => firstCardTitle(restarted)).toBe(earlierTitle)
    await restarted.screenshot({ path: path.join(shots, 'shelf-restart-recent-first-1180.png') })
    await restarted.getByRole('button', { name: `打开《${earlierTitle}》` }).click()
    await expect(restarted.getByTestId('reader-scroll')).toBeVisible()
    await expect.poll(async () => (await visibleMarker(restarted)).markerVisible).toBe(true)
    const cold = await visibleMarker(restarted)
    expect(cold.openingVisible).toBe(false)
    expect(cold.percentage).toBeGreaterThan(20)
    await restarted.screenshot({ path: path.join(shots, 'reader-restart-resumed-1180.png') })
  } finally {
    await app.close()
  }
})
