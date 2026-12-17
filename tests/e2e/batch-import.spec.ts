import { _electron as electron, expect, test } from '@playwright/test'
import path from 'node:path'
import { mkdir, readFile, writeFile } from 'node:fs/promises'

const root = path.resolve(__dirname, '../..')
const packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string

test('文件选择器允许多选，取消不导入，重复和缺失项不会阻断后续文件', async ({}, info) => {
  const profile = info.outputPath('profile')
  await mkdir(profile, { recursive: true })
  const files = ['山行.TXT', '失踪.txt', '别名.txt', '归途.txt'].map(name => info.outputPath(name))
  await writeFile(files[0], '沿着石阶登上山顶。')
  await writeFile(files[2], '沿着石阶登上山顶。')
  await writeFile(files[3], '归途上飘起了细雨。')
  const app = await electron.launch({ executablePath, args: packaged ? [] : [root],
    env: { ...process.env, CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: profile, CONGREAD_E2E_IMPORT_PATH: '' } })
  try {
    const page = await app.firstWindow()
    await app.evaluate(({ dialog }, paths) => {
      let cancelled = true
      dialog.showOpenDialog = (async (options: Electron.OpenDialogOptions) => {
        if (!options.properties?.includes('multiSelections') || !options.properties.includes('openFile')) {
          throw new Error('Expected native file multi-selection')
        }
        if (cancelled) {
          cancelled = false
          return { canceled: true, filePaths: paths }
        }
        return { canceled: false, filePaths: paths }
      }) as typeof dialog.showOpenDialog
    }, files)
    const pick = page.getByRole('button', { name: '选择 TXT 文件' })
    await pick.press('Enter')
    await expect(page.getByRole('button', { name: '导入 TXT', exact: true })).toBeEnabled()
    await expect(page.getByText('书架还是空的')).toBeVisible()
    await pick.press('Enter')
    await expect(page.getByText('已导入 2 本，重复 1 本，失败 1 本。')).toBeVisible()
    await expect(page.getByRole('article')).toHaveCount(2)
    const result = await page.evaluate(() => window.congRead.listBooks())
    if (!result.ok) throw new Error(result.error.message)
    expect(result.value.map(book => book.originalPath).sort()).toEqual([files[0], files[3]].sort())
    expect(await readFile(files[0], 'utf8')).toBe('沿着石阶登上山顶。')
  } finally { await app.close() }
})
