import { _electron as electron, expect, test } from '@playwright/test'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

const root = path.resolve(__dirname, '../..')
const packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string

test('Q12-04 批量选择在筛选切换后只保留当前结果', async ({}, info) => {
  test.setTimeout(90_000)
  const data = info.outputPath('data')
  const folder = info.outputPath('books')
  const shots = path.join(root, 'out', 'q12-04')
  await mkdir(data, { recursive: true })
  await mkdir(folder, { recursive: true })
  await mkdir(shots, { recursive: true })
  const finished = path.join(folder, '已读样书.txt')
  const unreadA = path.join(folder, '未读甲.txt')
  const unreadB = path.join(folder, '未读乙.txt')
  await writeFile(finished, '第一章 起航\n\n已读样书的合成正文。\n', 'utf8')
  await writeFile(unreadA, '第一章 闲笔\n\n未读甲的合成正文。\n', 'utf8')
  await writeFile(unreadB, '第一章 余墨\n\n未读乙的合成正文。\n', 'utf8')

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
    }, [finished, unreadA, unreadB])
    await page.getByRole('button', { name: '选择电子书' }).click()
    await expect(page.getByText('已导入 3 本，重复 0 本，失败 0 本，取消 0 本。')).toBeVisible({ timeout: 20_000 })
    await page.getByRole('button', { name: '关闭结果' }).click()

    await page.getByRole('button', { name: '整理《已读样书》' }).click()
    const organizer = page.getByRole('dialog', { name: '整理书籍' })
    await organizer.getByRole('combobox', { name: '阅读状态' }).selectOption('finished')
    await organizer.getByRole('button', { name: '保存' }).click()
    await expect(organizer).toBeHidden()
    await expect(page.getByText('已读', { exact: true }).first()).toBeVisible()
    await page.screenshot({ path: path.join(shots, 'shelf-before-select-1180.png') })

    await page.getByRole('button', { name: '选择', exact: true }).click()
    await expect(page.getByRole('status', { name: '选择状态' })).toHaveText('已选 0 本')
    await page.getByRole('checkbox', { name: '选择《已读样书》' }).check()
    await page.getByRole('checkbox', { name: '选择《未读甲》' }).check()
    await expect(page.getByRole('status', { name: '选择状态' })).toHaveText('已选 2 本')
    await page.screenshot({ path: path.join(shots, 'shelf-selected-1180.png') })

    await page.getByRole('group', { name: '书架筛选' }).getByRole('button', { name: '已读' }).click()
    await expect(page.getByRole('checkbox', { name: '选择《已读样书》' })).toBeChecked()
    await expect(page.getByRole('checkbox', { name: '选择《未读甲》' })).toHaveCount(0)
    await expect(page.getByRole('status', { name: '选择状态' })).toHaveText('已选 1 本')
    await page.screenshot({ path: path.join(shots, 'shelf-select-filtered-1180.png') })

    await page.getByRole('button', { name: '清除条件' }).click()
    await expect(page.getByRole('checkbox', { name: '选择《已读样书》' })).toBeChecked()
    await expect(page.getByRole('checkbox', { name: '选择《未读甲》' })).not.toBeChecked()
    await expect(page.getByRole('status', { name: '选择状态' })).toHaveText('已选 1 本')

    await page.getByRole('button', { name: '全选当前结果' }).click()
    await expect(page.getByRole('status', { name: '选择状态' })).toHaveText('已选 3 本')
    await page.getByRole('group', { name: '书架筛选' }).getByRole('button', { name: '未读' }).click()
    await expect(page.getByRole('status', { name: '选择状态' })).toHaveText('已选 2 本')
    await expect(page.getByRole('checkbox', { name: '选择《已读样书》' })).toHaveCount(0)
    await page.screenshot({ path: path.join(shots, 'shelf-select-unread-1180.png') })

    await page.getByRole('button', { name: '取消选择' }).click()
    await expect(page.getByRole('checkbox', { name: '选择《未读甲》' })).toHaveCount(0)
    await expect(page.getByRole('button', { name: '选择', exact: true })).toBeVisible()
  } finally {
    await app.close()
  }
})
