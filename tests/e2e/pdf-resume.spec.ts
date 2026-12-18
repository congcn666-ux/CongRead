import { _electron as electron, expect, test, type TestInfo } from '@playwright/test'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pdfFixture } from '../fixtures/pdf'

const root = path.resolve(__dirname, '../..')

function launchApp(userData: string, importPath?: string) {
  return electron.launch({
    executablePath: require('electron') as string,
    args: [root],
    env: {
      ...process.env,
      CONGREAD_E2E_MODE: '1',
      CONGREAD_E2E_USER_DATA: userData,
      ...(importPath ? { CONGREAD_E2E_IMPORT_PATH: importPath } : {}),
    },
  })
}

test('导入 PDF、翻页保存包含页码与 quote 的 PdfLocator，重启应用后自动续读且不改动原文件', async ({}, info: TestInfo) => {
  const userData = info.outputPath('profile')
  const sourcePdf = info.outputPath('harbor-outline.pdf')
  const originalContent = pdfFixture('outline')
  await writeFile(sourcePdf, originalContent, 'utf8')

  const firstApp = await launchApp(userData, sourcePdf)
  try {
    const page = await firstApp.firstWindow()
    await page.getByRole('heading', { name: 'CongRead', exact: true }).waitFor()

    // 通过测试导入入口导入本地 PDF
    await page.getByRole('button', { name: '导入 TXT' }).click()
    const bookButton = page.getByRole('button', { name: '打开《harbor-outline》' })
    await expect(bookButton).toBeVisible()
    await bookButton.click()

    // 打开 PDF 后确认页面渲染、文字层与页码指示器
    const indicator = page.getByTestId('pdf-page-indicator')
    await expect(indicator).toHaveText('第 1 / 3 页')
    await expect(page.getByLabel('第 1 页', { exact: true })).toHaveAttribute('data-render-status', 'rendered')

    // 跳转到第 2 页并验证文字层与进度
    const pageInput = page.getByLabel('跳转页码')
    await pageInput.fill('2')
    await pageInput.press('Enter')
    await expect(indicator).toHaveText('第 2 / 3 页')
    await expect(page.getByLabel('第 2 页', { exact: true })).toHaveAttribute('data-render-status', 'rendered')
    await expect(page.locator('[data-pdf-text-page="1"]')).toContainText('Page 2')

    // 切换到单页模式验证交互，再切回连续模式
    await page.getByRole('button', { name: '单页', exact: true }).click()
    await expect(indicator).toHaveText('第 2 / 3 页')
    await page.getByRole('button', { name: '连续', exact: true }).click()
    await expect(indicator).toHaveText('第 2 / 3 页')

    // 返回书架触发进度落盘并释放 PDF.js worker
    await page.getByRole('button', { name: /书架/ }).click()
    await expect(page.getByRole('heading', { name: 'CongRead', exact: true })).toBeVisible()
    await expect.poll(() => page.workers().some(worker => worker.url().includes('pdf.worker'))).toBe(false)

    // 校验已持久化的 PdfLocator 携带页码与 quote
    const books = await page.evaluate(() => window.congRead.listBooks())
    expect(books.ok).toBe(true)
    if (books.ok) {
      expect(books.value).toHaveLength(1)
      expect(books.value[0]).toMatchObject({
        format: 'pdf',
        title: 'harbor-outline',
        progress: {
          locator: {
            schemaVersion: 1,
            format: 'pdf',
            pageIndex: 1,
            quote: { exact: 'Page 2' },
          },
        },
      })
      expect(books.value[0]!.progress.percentage).toBeGreaterThan(0)
    }
  } finally {
    await firstApp.close()
  }

  // 冷重启应用，验证打开同一 PDF 自动续读至第 2 页
  const secondApp = await launchApp(userData)
  try {
    const page = await secondApp.firstWindow()
    await page.getByRole('heading', { name: 'CongRead', exact: true }).waitFor()
    const bookButton = page.getByRole('button', { name: '打开《harbor-outline》' })
    await expect(bookButton).toBeVisible()
    await bookButton.click()

    await expect(page.getByTestId('pdf-page-indicator')).toHaveText('第 2 / 3 页')
    await expect(page.getByLabel('第 2 页', { exact: true })).toHaveAttribute('data-render-status', 'rendered')
    await expect(page.locator('[data-pdf-text-page="1"]')).toContainText('Page 2')

    // 返回书架确认 worker 干净关闭
    await page.getByRole('button', { name: /书架/ }).click()
    await expect.poll(() => page.workers().some(worker => worker.url().includes('pdf.worker'))).toBe(false)
  } finally {
    await secondApp.close()
  }

  expect(await readFile(sourcePdf, 'utf8')).toBe(originalContent)
})
