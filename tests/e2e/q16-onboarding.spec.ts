import { _electron as electron, expect, test } from '@playwright/test'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

const root = path.resolve(__dirname, '../..')
const packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string

test('Q16 空书架只有一个主文件入口', async ({}, info) => {
  const app = await electron.launch({ executablePath, args: packaged ? [] : [root], env: {
    ...process.env, CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: info.outputPath('profile'),
  } })
  try {
    const page = await app.firstWindow()
    const pick = page.getByRole('button', { name: '选择电子书' })
    await expect(pick).toBeVisible()
    await page.screenshot({ path: path.join(root, 'out/q16-01/empty.png') })
    await expect(page.getByRole('button', { name: /^(选择|导入)电子书$/ })).toHaveCount(1)
    await expect(pick).toHaveClass(/primary-button/)
    await expect(page.getByRole('button', { name: '导入文件夹' })).toBeEnabled()
    await page.context().setOffline(true)
    const sample = page.getByRole('button', { name: '添加离线示例《过桥的风》' })
    await expect(sample).toBeVisible()
    expect(await page.evaluate(() => window.congRead.listBooks())).toMatchObject({ ok: true, value: [] })
    await page.screenshot({ path: path.join(root, 'out/q16-02/offer.png') })
    await sample.press('Enter')
    await expect(sample).toHaveCount(0)
    await page.getByRole('button', { name: '打开《过桥的风》' }).press('Enter')
    await expect(page.getByTestId('reader-scroll')).toContainText('最后一枚铜铃')
    await page.screenshot({ path: path.join(root, 'out/q16-02/reading.png') })
    await page.getByRole('button', { name: '书架', exact: true }).press('Enter')
    const matches = () => page.evaluate(() => window.congRead.search.query({
      schemaVersion: 1, scope: { kind: 'library' }, keyword: '最后一枚铜铃', filters: { fields: ['body'] },
    }))
    await expect.poll(matches, { timeout: 15000 }).toMatchObject({ ok: true, value: { total: 1 } })
    page.on('dialog', dialog => dialog.accept())
    await page.getByRole('button', { name: '删除《过桥的风》' }).press('Enter')
    await expect(sample).toBeVisible()
    await expect.poll(matches).toMatchObject({ ok: true, value: { total: 0 } })
    expect(await page.evaluate(() => window.congRead.listBooks())).toMatchObject({ ok: true, value: [] })
    await page.screenshot({ path: path.join(root, 'out/q16-03/removed.png') })
    await sample.press('Enter')
    await expect(page.getByRole('alert')).toContainText('请从回收站恢复')
    await page.getByRole('button', { name: '回收站', exact: true }).press('Enter')
    const restore = page.getByRole('button', { name: '恢复《过桥的风》' })
    await restore.press('Enter')
    await expect(restore).toHaveCount(0)
    await page.getByRole('button', { name: '返回书架' }).press('Enter')
    await expect(page.getByRole('button', { name: '打开《过桥的风》' })).toBeVisible()
    await page.screenshot({ path: path.join(root, 'out/q16-03/restored.png') })
    await expect.poll(matches, { timeout: 15000 }).toMatchObject({ ok: true, value: { total: 1 } })
  } finally {
    await app.close()
  }
})

test('Q16 已有书库启动可直接续读，示例不抢占入口', async ({}, info) => {
  const profile = info.outputPath('profile')
  const source = info.outputPath('驿站.txt')
  await mkdir(profile, { recursive: true })
  await writeFile(source, '沿着旧道出发。\n\n'.repeat(80) + '抵达最后一座驿站。')
  for (const fresh of [true, false]) {
    const app = await electron.launch({ executablePath, args: packaged ? [] : [root], env: {
      ...process.env, CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: profile, CONGREAD_E2E_IMPORT_PATH: source,
    } })
    try {
      const page = await app.firstWindow()
      if (fresh) await page.getByRole('button', { name: '选择电子书' }).press('Enter')
      const open = page.getByRole('button', { name: '打开《驿站》' })
      await expect(open).toBeInViewport()
      await expect(page.locator('.sample-book')).toHaveCount(0)
      if (!fresh) await page.screenshot({ path: path.join(root, 'out/q16-04/return.png') })
      await open.press('Enter')
      const reader = page.getByTestId('reader-scroll')
      if (fresh) await reader.press('End')
      await expect(reader.getByText('抵达最后一座驿站。')).toBeInViewport()
      await page.screenshot({ path: path.join(root, 'out/q16-04', fresh ? 'before.png' : 'resumed.png') })
    } finally {
      await app.close()
    }
  }
})
