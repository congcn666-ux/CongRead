import { _electron as electron, expect, test } from '@playwright/test'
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
  } finally {
    await app.close()
  }
})
