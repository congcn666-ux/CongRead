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
    await expect(page.getByText('已导入 2 本，重复 1 本，失败 1 本，取消 0 本。')).toBeVisible()
    const destination = info.outputPath('errors.txt')
    await app.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath })
    }, destination)
    await page.getByRole('button', { name: '导出错误码' }).press('Enter')
    await expect(page.getByText('已导出错误码')).toBeVisible()
    expect(await readFile(destination, 'utf8')).toMatch(/^2\t[A-Z_]+\n3\tDUPLICATE_BOOK$/)
    await expect(page.getByRole('article')).toHaveCount(2)
    const result = await page.evaluate(() => window.congRead.listBooks())
    if (!result.ok) throw new Error(result.error.message)
    expect(result.value.map(book => book.originalPath).sort()).toEqual([files[0], files[3]].sort())
    expect(await readFile(files[0], 'utf8')).toBe('沿着石阶登上山顶。')
  } finally { await app.close() }
})

test('从文件夹递归导入 TXT 并显示逐项结果，忽略隐藏目录和其他格式', async ({}, info) => {
  test.setTimeout(60_000)
  const profile = info.outputPath('profile')
  const folder = info.outputPath('books-to-import')
  const first = path.join(folder, '01-山行.txt')
  const duplicate = path.join(folder, '02-目录', '别名.txt')
  const empty = path.join(folder, '03-空文件.txt')
  const nested = path.join(folder, '04-目录', '内层', '归途.TXT')
  const hidden = path.join(folder, '.隐藏', '隐藏书籍.txt')
  const otherFormat = path.join(folder, '忽略.md')
  const firstText = '沿着石阶登上山顶。'
  const nestedText = '归途上飘起了细雨。'
  await mkdir(profile, { recursive: true })
  await Promise.all([duplicate, nested, hidden].map(file => mkdir(path.dirname(file), { recursive: true })))
  await Promise.all([
    writeFile(first, firstText),
    writeFile(duplicate, firstText),
    writeFile(empty, ''),
    writeFile(nested, nestedText),
    writeFile(hidden, '隐藏目录中的测试正文。'),
    writeFile(otherFormat, '当前不导入 Markdown。'),
  ])

  const app = await electron.launch({
    executablePath,
    args: packaged ? [] : [root],
    env: { ...process.env, CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: profile, CONGREAD_E2E_IMPORT_PATH: '' },
  })
  try {
    const page = await app.firstWindow()
    await app.evaluate(({ dialog }, selectedFolder) => {
      dialog.showOpenDialog = (async (
        first: Electron.BrowserWindow | Electron.OpenDialogOptions,
        second?: Electron.OpenDialogOptions,
      ) => {
        const options = second ?? first as Electron.OpenDialogOptions
        if (!options.properties?.includes('openDirectory') || options.properties.includes('openFile')) {
          throw new Error('文件夹导入应打开原生目录选择器')
        }
        return { canceled: false, filePaths: [selectedFolder] }
      }) as typeof dialog.showOpenDialog
    }, folder)
    await page.getByRole('button', { name: '导入文件夹', exact: true }).press('Enter')

    const results = page.getByRole('region', { name: '批量导入', exact: true })
    const close = results.getByRole('button', { name: '关闭结果', exact: true })
    await expect(close).toBeVisible()
    for (const file of [first, duplicate, empty, nested]) {
      await expect(results.getByText(path.basename(file), { exact: true })).toBeVisible()
    }
    for (const status of ['成功', '重复', '失败']) {
      await expect(results.getByText(status, { exact: true }).first()).toBeVisible()
    }
    await expect(results.getByText(path.basename(hidden), { exact: true })).toHaveCount(0)
    await expect(results.getByText(path.basename(otherFormat), { exact: true })).toHaveCount(0)

    const result = await page.evaluate(() => window.congRead.listBooks())
    if (!result.ok) throw new Error(result.error.message)
    expect(result.value.map(book => book.originalPath).sort()).toEqual([first, nested].sort())
    expect(await readFile(nested, 'utf8')).toBe(nestedText)
    await close.press('Enter')
    await expect(results).toBeHidden()
    await expect(page.getByRole('article')).toHaveCount(2)
  } finally { await app.close() }
})
