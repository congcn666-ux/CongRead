import { _electron as electron, expect, test } from '@playwright/test'
import path from 'node:path'
import { mkdir, readFile, writeFile } from 'node:fs/promises'

const root = path.resolve(__dirname, '../..')
const packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string

test('书籍信息接口拒绝非法提交，保存后跨重启恢复导入值且不修改原文件', async ({}, info) => {
  const profile = info.outputPath('profile')
  const source = info.outputPath('山路.txt')
  await mkdir(profile, { recursive: true })
  await writeFile(source, '绕过溪谷，听见松涛。')
  const launch = () => electron.launch({ executablePath, args: packaged ? [] : [root],
    env: { ...process.env, CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: profile, CONGREAD_E2E_IMPORT_PATH: source } })
  let app = await launch()
  let id: string
  const imported = { title: '山路', author: null, description: null }
  const current = { title: '溪谷', author: '林', description: '山间\n见闻' }
  try {
    const page = await app.firstWindow()
    await page.getByRole('button', { name: '选择 TXT 文件' }).press('Enter')
    await expect(page.getByRole('heading', { name: '山路' })).toBeVisible()
    const books = await page.evaluate(() => window.congRead.listBooks())
    if (!books.ok) throw new Error(books.error.message)
    id = books.value[0]!.id
    const save = (title: string) => page.evaluate(({ bookId, metadata }) =>
      window.congRead.library.metadata({ bookId, action: 'save', metadata }),
    { bookId: id, metadata: { ...current, title } })
    expect(await save('  ')).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
    expect(await save(' 溪谷 ')).toEqual({ ok: true, value: { current, imported } })
  } finally { await app.close() }
  app = await launch()
  try {
    const page = await app.firstWindow()
    await expect(page.getByRole('heading', { name: '溪谷' })).toBeVisible()
    const metadata = (action: 'read' | 'restore') => page.evaluate(request =>
      window.congRead.library.metadata(request), { bookId: id, action })
    expect(await metadata('read')).toEqual({ ok: true, value: { current, imported } })
    expect(await metadata('restore')).toEqual({ ok: true, value: { current: imported, imported } })
    expect(await readFile(source, 'utf8')).toBe('绕过溪谷，听见松涛。')
  } finally { await app.close() }
})
