import { _electron as electron, expect, test } from '@playwright/test'
import path from 'node:path'
import { mkdir, writeFile } from 'node:fs/promises'

const root = path.resolve(__dirname, '../..')
const packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string

test('书架备份、异库预览、取消、确认与重启读取', async ({}, info) => {
  const file = info.outputPath('书库.congread-backup')
  const source = info.outputPath('南山.txt')
  await writeFile(source, '第一章\n晚风吹过山谷。')
  async function launch(name: string) {
    const profile = info.outputPath(name)
    await mkdir(profile, { recursive: true })
    return electron.launch({ executablePath, args: packaged ? [] : [root],
      env: { ...process.env, CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: profile, CONGREAD_E2E_IMPORT_PATH: source } })
  }
  let app = await launch('source')
  try {
    const page = await app.firstWindow()
    await page.getByRole('button', { name: '选择 TXT 文件' }).press('Enter')
    await expect(page.getByRole('heading', { name: '南山' })).toBeVisible()
    await app.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath })
    }, file)
    await page.getByRole('button', { name: '备份书库' }).press('Enter')
    await page.getByRole('button', { name: '选择保存位置' }).press('Enter')
    await expect(page.getByText('备份已保存。')).toBeVisible()
  } finally { await app.close() }
  app = await launch('destination')
  try {
    const page = await app.firstWindow()
    await app.evaluate(({ dialog }, filePath) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filePath] })
    }, file)
    for (const action of ['取消恢复', '确认合并']) {
      await page.getByRole('button', { name: '备份书库' }).press('Enter')
      await page.getByRole('button', { name: '从备份恢复' }).press('Enter')
      await expect(page.getByText(/新增 1 本 · 重复 0 本/)).toBeVisible()
      expect(await page.evaluate(() => window.congRead.listBooks())).toMatchObject({ ok: true, value: [] })
      await page.getByRole('button', { name: action }).press('Enter')
    }
    await expect(page.getByText(/恢复完成，新增 1 本/)).toBeVisible()
    await page.getByRole('button', { name: '关闭', exact: true }).press('Enter')
    await expect(page.getByRole('heading', { name: '南山' })).toBeVisible()
  } finally { await app.close() }
  app = await launch('destination')
  try {
    const page = await app.firstWindow()
    await expect(page.getByRole('heading', { name: '南山' })).toBeVisible()
  } finally { await app.close() }
})
