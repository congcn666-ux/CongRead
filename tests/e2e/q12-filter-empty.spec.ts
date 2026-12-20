import { _electron as electron, expect, test } from '@playwright/test'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

const root = path.resolve(__dirname, '../..')
const packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string

test('Q12-03 筛选无结果时显示空态，清除条件恢复书架', async ({}, info) => {
  test.setTimeout(90_000)
  const data = info.outputPath('data')
  const folder = info.outputPath('books')
  const shots = path.join(root, 'out', 'q12-03')
  await mkdir(data, { recursive: true })
  await mkdir(folder, { recursive: true })
  await mkdir(shots, { recursive: true })
  const first = path.join(folder, '山海旧录.txt')
  const second = path.join(folder, '溪谷散记.txt')
  await writeFile(first, '第一章 起航\n\n山海旧录的合成正文。\n', 'utf8')
  await writeFile(second, '第一章 闲笔\n\n溪谷散记的合成正文。\n', 'utf8')

  const app = await electron.launch({
    executablePath,
    args: packaged ? [] : [root],
    env: { ...process.env, CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: data, CONGREAD_E2E_IMPORT_PATH: '' },
  })
  try {
    const page = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1180, 800))
    await app.evaluate(({ dialog }, filePaths) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths })) as typeof dialog.showOpenDialog
    }, [first, second])
    await page.getByRole('button', { name: '选择电子书' }).click()
    await expect(page.getByText('已导入 2 本，重复 0 本，失败 0 本，取消 0 本。')).toBeVisible({ timeout: 20_000 })
    await page.getByRole('button', { name: '关闭结果' }).click()
    await expect(page.getByRole('button', { name: '打开《山海旧录》' })).toBeVisible()
    await page.screenshot({ path: path.join(shots, 'shelf-before-filter-1180.png') })

    const filters = page.getByRole('group', { name: '书架筛选' })
    await filters.getByRole('button', { name: '已读' }).click()
    const empty = page.getByRole('status').filter({ hasText: '没有符合条件的书籍' })
    await expect(empty).toBeVisible()
    await expect(page.getByRole('button', { name: '打开《山海旧录》' })).toHaveCount(0)
    await expect(page.getByText('0 / 2 本')).toBeVisible()
    await expect(filters.getByRole('button', { name: '清除条件' })).toBeVisible()
    await page.screenshot({ path: path.join(shots, 'shelf-filter-empty-1180.png') })

    await filters.getByRole('button', { name: '清除条件' }).press('Enter')
    await expect(empty).toHaveCount(0)
    await expect(page.getByRole('button', { name: '打开《山海旧录》' })).toBeVisible()
    await expect(page.getByRole('button', { name: '打开《溪谷散记》' })).toBeVisible()
    await expect(page.getByLabel('排序依据')).toHaveValue('lastReadAt')
    await expect(filters.getByRole('button', { name: '已读' })).toHaveAttribute('aria-pressed', 'false')
    await page.screenshot({ path: path.join(shots, 'shelf-after-clear-1180.png') })

    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(760, 800))
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBeGreaterThan(720)
    await filters.getByRole('button', { name: '已读' }).click()
    await expect(empty).toBeVisible()
    await expect(filters.getByRole('button', { name: '清除条件' })).toBeVisible()
    await page.screenshot({ path: path.join(shots, 'shelf-filter-empty-760.png') })
    await filters.getByRole('button', { name: '清除条件' }).click()
    await expect(page.getByRole('button', { name: '打开《山海旧录》' })).toBeVisible()
  } finally {
    await app.close()
  }
})
