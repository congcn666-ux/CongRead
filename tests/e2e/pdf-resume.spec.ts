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

test('千页 PDF 连续滚动和缩放保持虚拟窗口，跨页搜索后单页重开并释放线程', async ({}, info) => {
  const file = info.outputPath('long-book.pdf')
  const source = pdfFixture('large')
  await writeFile(file, source)
  const app = await launchApp(info.outputPath('profile'), file)
  try {
    const page = await app.firstWindow()
    const open = page.getByRole('button', { name: '打开《long-book》' })
    const indicator = page.getByTestId('pdf-page-indicator')
    const viewport = page.getByRole('region', { name: 'PDF 页面视图' })
    const canvases = viewport.locator('canvas')
    const memoryKiB = () => app.evaluate(({ app }) =>
      app.getAppMetrics().reduce((sum, item) => sum + item.memory.workingSetSize, 0))
    const workers = () => page.workers().filter(worker => worker.url().includes('pdf.worker')).length
    await page.getByRole('button', { name: '选择电子书' }).click()
    await open.waitFor()
    const shelfKiB = await memoryKiB()
    await open.click()
    await expect(indicator).toHaveText('第 1 / 1000 页')
    await expect(viewport.locator('[data-page-index="0"]')).toHaveAttribute('data-render-status', 'rendered')
    const firstKiB = await memoryKiB()
    await page.screenshot({ path: info.outputPath('pdf-first.png') })
    await page.getByRole('button', { name: '连续', exact: true }).click()
    await page.getByLabel('缩放比例').selectOption('2')
    await expect(viewport.locator('[data-page-index="0"]')).toHaveAttribute('data-render-status', 'rendered')
    const oldCanvas = await viewport.locator('[data-page-index="0"] canvas').elementHandle()
    if (!oldCanvas) throw new Error('首屏画布未挂载')
    await expect.poll(() => oldCanvas.evaluate(canvas => (canvas as HTMLCanvasElement).width)).toBeGreaterThan(0)
    await page.screenshot({ path: path.join(root, 'out/q21-01/first.png') })
    await viewport.evaluate(node => { node.scrollTop = (node.scrollHeight - node.clientHeight) / 2 })
    await expect(indicator).toHaveText(/第 50[01] \/ 1000 页/)
    await expect(viewport.locator('[data-page-index="0"]')).toHaveCount(0)
    await expect(viewport.locator('[data-pdf-text-page="499"]')).toContainText('Page 500')
    await expect.poll(() => oldCanvas.evaluate(el => {
      const canvas = el as HTMLCanvasElement
      return [canvas.isConnected, canvas.width, canvas.height]
    })).toEqual([false, 0, 0])
    await oldCanvas.dispose()
    await page.screenshot({ path: path.join(root, 'out/q21-01/middle.png') })
    const currentPage = await indicator.innerText()
    const index = Number(currentPage.match(/\d+/)![0]) - 1
    const target = viewport.locator(`[data-pdf-text-page="${index}"]`)
    const relativeY = () => target.evaluate(el => {
      const view = el.closest('.pdf-page-viewport') ?? el.closest('[aria-label="PDF 页面视图"]')!
      const rect = el.getBoundingClientRect()
      return Math.max(0, (view.getBoundingClientRect().top - rect.top) / rect.height)
    })
    await expect(target).toBeInViewport()
    const y = await relativeY()
    await page.getByLabel('缩放比例').selectOption('3')
    await expect(viewport.locator('[data-page-index="499"]')).toHaveAttribute('data-render-status', 'rendered')
    await expect(indicator).toHaveText(currentPage)
    await expect(target).toBeInViewport()
    await expect.poll(relativeY).toBeCloseTo(y, 1)
    await page.screenshot({ path: path.join(root, 'out/q21-02/zoom.png') })
    // At 300%, each page is 300 CSS pixels tall. Allow partial ends and one overscan page per side.
    expect(await canvases.count()).toBeLessThanOrEqual(await viewport.evaluate(node => Math.ceil(node.clientHeight / 300) + 3))
    await page.getByRole('button', { name: '搜索', exact: true }).click()
    const query = page.getByLabel('搜索正文')
    await query.fill('Page 937')
    await query.press('Enter')
    await expect(viewport.locator('[data-pdf-search-page="936"] [data-pdf-search-highlight="active"]')).toBeInViewport()
    await page.getByRole('button', { name: '关闭搜索' }).click()
    await page.getByRole('button', { name: '单页', exact: true }).click()
    await expect(indicator).toHaveText('第 937 / 1000 页')
    await expect(canvases).toHaveCount(1)
    await expect.poll(workers).toBe(1)
    await expect(viewport.locator('[data-page-index="936"]')).toHaveAttribute('data-render-status', 'rendered')
    const page937KiB = await memoryKiB()
    await page.screenshot({ path: info.outputPath('pdf-937.png') })
    await page.getByRole('button', { name: /书架/ }).click()
    await expect.poll(workers).toBe(0)
    console.log(JSON.stringify({ shelfKiB, firstKiB, page937KiB, closedKiB: await memoryKiB() }))
    await open.click()
    await expect(indicator).toHaveText('第 937 / 1000 页')
    await expect(viewport.locator('[data-pdf-text-page="936"]')).toContainText('Page 937')
    await expect(viewport.locator('[data-pdf-search-highlight]')).toHaveCount(0)
    await page.getByRole('button', { name: /书架/ }).click()
    await expect.poll(workers).toBe(0)
  } finally {
    await app.close()
  }
  expect(await readFile(file, 'utf8')).toBe(source)
})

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
    await page.getByRole('button', { name: '选择电子书' }).click()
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

test('Q22 连续模式冷重启恢复第二页内的相对位置', async ({}, info) => {
  const profile = info.outputPath('profile')
  const file = info.outputPath('长页.pdf')
  // Keep the encoded byte length unchanged so the cross-reference table stays valid.
  await writeFile(file, pdfFixture('outline').replaceAll('180 100]', '180 900]').replaceAll('12 50 Td', '9 540 Td'))
  for (const fresh of [true, false]) {
    const app = await launchApp(profile, fresh ? file : undefined)
    try {
      const page = await app.firstWindow()
      if (fresh) await page.getByRole('button', { name: '选择电子书' }).click()
      await page.getByRole('button', { name: '打开《长页》' }).click()
      const viewport = page.getByRole('region', { name: 'PDF 页面视图' })
      if (fresh) await page.getByRole('button', { name: '下一页', exact: true }).click()
      const frame = viewport.locator('[data-page-index="1"]')
      await expect(frame).toHaveAttribute('data-render-status', 'rendered')
      const viewportHandle = await viewport.elementHandle()
      if (!viewportHandle) throw Error('未找到 PDF 视图')
      const position = () => frame.evaluate((el, scroll) => {
        const rect = el.getBoundingClientRect()
        return (scroll.getBoundingClientRect().top - rect.top) / rect.height
      }, viewportHandle)
      if (fresh) await frame.evaluate((el, scroll) => {
        const rect = el.getBoundingClientRect()
        scroll.scrollTop += rect.top - scroll.getBoundingClientRect().top + rect.height * 0.35
      }, viewportHandle)
      await expect.poll(position).toBeCloseTo(0.35, 2)
      await expect(page.getByTestId('pdf-page-indicator')).toHaveText('第 2 / 3 页')
      await expect(frame.getByText('Page 2')).toBeInViewport()
      await page.screenshot({ path: path.join(root, 'out/q22-03', fresh ? 'before.png' : 'after.png') })
      await page.getByRole('button', { name: '书架', exact: true }).click()
      await expect.poll(() => page.evaluate(() => window.congRead.listBooks())).toMatchObject({
        ok: true, value: [{ progress: { locator: { pageIndex: 1, y: expect.closeTo(0.35, 2) } } }],
      })
    } finally {
      await app.close()
    }
  }
})
