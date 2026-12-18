import { _electron as electron, expect, test } from '@playwright/test'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'

const root = path.resolve(__dirname, '../..')
const packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string

test('键盘撤销、跨重启回收站恢复和返回书架保留原文件', async ({}, info) => {
  const profile = info.outputPath('profile'), source = info.outputPath('林间.txt')
  await mkdir(profile, { recursive: true })
  await writeFile(source, '小径通向山谷。')
  const launch = () => electron.launch({ executablePath, args: packaged ? [] : [root],
    env: { ...process.env, CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: profile, CONGREAD_E2E_IMPORT_PATH: source } })
  let app = await launch()
  try {
    const page = await app.firstWindow()
    await page.getByRole('button', { name: '选择 TXT 文件' }).press('Enter')
    const remove = page.getByRole('button', { name: '删除《林间》' })
    const undo = page.getByRole('button', { name: '撤销删除' })
    page.on('dialog', dialog => dialog.accept())
    await expect(page.getByRole('button', { name: '整理《林间》' })).toBeVisible()
    await remove.press('Enter')
    await expect(undo).toBeFocused()
    await undo.press('Enter')
    await expect(remove).toBeEnabled()
    await remove.press('Enter')
    await expect(undo).toBeVisible()
  } finally { await app.close() }
  app = await launch()
  try {
    const page = await app.firstWindow()
    const trash = page.getByRole('button', { name: '回收站', exact: true })
    await trash.press('Enter')
    const restore = page.getByRole('button', { name: '恢复《林间》' })
    await expect(restore).toBeVisible()
    await page.screenshot({ path: info.outputPath('trash.png') })
    await restore.press('Enter')
    await expect(restore).toHaveCount(0)
    await page.getByRole('button', { name: '返回书架' }).press('Enter')
    await expect(trash).toBeFocused()
    await expect(page.getByRole('button', { name: '打开《林间》' })).toBeVisible()
    expect(await readFile(source, 'utf8')).toBe('小径通向山谷。')
  } finally { await app.close() }
})
