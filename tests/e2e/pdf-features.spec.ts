import { _electron as electron, expect, test, type TestInfo } from '@playwright/test'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pdfFixture, pdfWithMixedActions } from '../fixtures/pdf'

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

test('PDF 隔离混合动作，仅允许书内链接通过键盘翻页', async ({}, info) => {
  const file = info.outputPath('mixed-actions.pdf')
  await writeFile(file, pdfWithMixedActions())
  const app = await launchApp(info.outputPath('profile'), file)
  try {
    const page = await app.firstWindow()
    await page.getByRole('heading', { name: 'CongRead', exact: true }).waitFor()
    const initialUrl = page.url()
    const requests: string[] = []
    page.on('request', request => { if (request.url().includes('example.invalid')) requests.push(request.url()) })
    await page.getByRole('button', { name: '选择电子书' }).click()
    await page.getByRole('button', { name: '打开《mixed-actions》' }).click()
    const frame = page.locator('.pdf-page-frame[data-page-index="0"]')
    const link = frame.getByRole('button', { name: '跳转到第 2 页' })
    await expect(link).toBeVisible()
    await expect(frame.locator('.pdf-link-layer > *')).toHaveCount(1)
    await expect(frame.locator('a, object, embed, iframe, script, input, [href], [src]')).toHaveCount(0)
    await expect(frame.locator('.pdf-text-layer button')).toHaveCount(0)
    await link.press('Enter')
    await expect(page.getByTestId('pdf-page-indicator')).toHaveText('第 2 / 2 页')
    expect(await page.evaluate(() => 'congReadPdfMarker' in globalThis)).toBe(false)
    expect(requests).toEqual([])
    expect(page.url()).toBe(initialUrl)
    expect(app.windows()).toHaveLength(1)
  } finally {
    await app.close()
  }
})

test('文字型 PDF 支持目录跳转、书内搜索高亮、书签与选区批注持久化；扫描型 PDF 搜索明确降级无 OCR', async ({}, info: TestInfo) => {
  const userData = info.outputPath('profile')
  const outlinePdf = info.outputPath('harbor-outline.pdf')
  const scanPdf = info.outputPath('harbor-scan.pdf')
  await writeFile(outlinePdf, pdfFixture('outline'), 'utf8')
  await writeFile(scanPdf, pdfFixture('scan'), 'utf8')

  // 第一次启动：导入 outline PDF 并验证目录、搜索、书签和选区批注
  const firstApp = await launchApp(userData, outlinePdf)
  try {
    const page = await firstApp.firstWindow()
    await page.getByRole('heading', { name: 'CongRead', exact: true }).waitFor()

    await page.getByRole('button', { name: '选择电子书' }).click()
    await page.getByRole('button', { name: '打开《harbor-outline》' }).click()

    const indicator = page.getByTestId('pdf-page-indicator')
    await expect(indicator).toHaveText('第 1 / 3 页')
    await expect(page.getByLabel('第 1 页', { exact: true })).toHaveAttribute('data-render-status', 'rendered')

    // 1. 目录面板：层级目录跳转
    await page.getByRole('button', { name: '目录', exact: true }).click()
    const chapterPanel = page.getByRole('region', { name: '目录' })
    await expect(chapterPanel.getByRole('button', { name: /Harbor/ })).toBeVisible()
    await chapterPanel.getByRole('button', { name: /Return/ }).click()
    await expect(indicator).toHaveText('第 3 / 3 页')
    await expect(page.getByLabel('第 3 页', { exact: true })).toHaveAttribute('data-render-status', 'rendered')
    await chapterPanel.getByRole('button', { name: /Pier/ }).click()
    await expect(indicator).toHaveText('第 2 / 3 页')
    await expect(chapterPanel.getByRole('button', { name: /Pier/ })).toHaveAttribute('aria-current', 'location')
    await page.getByRole('button', { name: '关闭目录' }).click()

    // 2. 书内搜索：逐页检索、跳转与页内高亮
    await page.getByRole('button', { name: '搜索', exact: true }).click()
    const searchPanel = page.getByRole('region', { name: '书内搜索' })
    const searchInput = searchPanel.getByLabel('搜索正文')
    await expect(searchInput).toBeEnabled()
    await searchInput.fill('Page 3')
    await searchInput.press('Enter')
    await expect(searchPanel.getByRole('status', { name: '搜索状态' })).toContainText('共 1 处匹配')
    await expect(indicator).toHaveText('第 3 / 3 页')
    await expect(page.locator('[data-pdf-search-page="2"] [data-pdf-search-highlight="active"]')).toBeVisible()
    await searchPanel.getByRole('button', { name: '关闭搜索' }).click()
    await expect(page.locator('[data-pdf-search-highlight="active"]')).toHaveCount(0)

    // 3. 书签：添加、列表展示、从其他页跳转回书签位置
    await page.getByRole('button', { name: '添加书签' }).click()
    await expect(page.getByRole('status', { name: '书签状态' })).toHaveText('已添加书签')
    await page.getByRole('button', { name: '上一页' }).click()
    await expect(indicator).toHaveText('第 2 / 3 页')
    await page.getByRole('button', { name: '书签', exact: true }).click()
    const bookmarkPanel = page.getByRole('region', { name: '书签列表' })
    await expect(bookmarkPanel.getByRole('button', { name: /跳转到书签/ })).toContainText('第 3 页')
    await bookmarkPanel.getByRole('button', { name: /跳转到书签/ }).click()
    await expect(indicator).toHaveText('第 3 / 3 页')
    await bookmarkPanel.getByRole('button', { name: '关闭书签' }).click()

    // 4. 选区批注：在第 3 页文字层选中文字创建高亮与笔记
    await expect(page.locator('[data-pdf-text-page="2"] [data-pdf-run-index="0"]')).toContainText('Page 3')
    await page.screenshot({ path: path.join(root, 'out/q21-03/before.png') })
    await page.evaluate(() => {
      const run = document.querySelector<HTMLElement>('[data-pdf-text-page="2"] [data-pdf-run-index="0"]')
      if (!run?.firstChild) throw new Error('missing text run')
      const range = document.createRange()
      range.selectNodeContents(run.firstChild)
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
      document.dispatchEvent(new Event('selectionchange'))
    })
    const toolbar = page.getByRole('group', { name: '选区批注' })
    await expect(toolbar).toBeVisible()
    const selection = await page.evaluate(() => {
      const selected = window.getSelection()!
      const bounds = selected.getRangeAt(0).getBoundingClientRect()
      const canvas = document.querySelector<HTMLCanvasElement>('[data-page-index="2"] canvas')!
      const rect = canvas.getBoundingClientRect()
      const sx = canvas.width / rect.width, sy = canvas.height / rect.height
      const pixels = canvas.getContext('2d')!.getImageData((bounds.left - rect.left) * sx,
        (bounds.top - rect.top) * sy, bounds.width * sx, bounds.height * sy)
      let ink = 0
      for (let i = 0; i < pixels.data.length; i += 4) {
        if (pixels.data[i + 3] > 128 && pixels.data[i] < 100) ink++
      }
      let copied = ''
      document.addEventListener('copy', event => {
        event.preventDefault()
        copied = selected.toString()
      }, { once: true })
      document.execCommand('copy')
      const run = selected.anchorNode!.parentElement!
      return { copied, ink, widthError: Math.abs(bounds.width - Number(run.dataset.normW) * rect.width) }
    })
    expect(selection.copied).toContain('Page 3')
    expect(selection.ink).toBeGreaterThan(20)
    expect(selection.widthError).toBeLessThan(1)
    await page.screenshot({ path: path.join(root, 'out/q21-03/selected.png') })
    await toolbar.getByRole('button', { name: '写笔记' }).click()
    const noteDialog = page.getByRole('dialog', { name: '写笔记' })
    await expect(noteDialog).toBeVisible()
    await noteDialog.getByLabel('笔记内容').fill('第三页批注内容')
    await noteDialog.getByRole('button', { name: '保存笔记' }).click()
    await expect(noteDialog).toBeHidden()
    await expect(page.locator('[data-pdf-marks-page="2"] [data-mark-kind="note"]')).toBeVisible()

    // 跳回第 1 页，再从批注面板点击“跳回原文”回到第 3 页
    const pageInput = page.getByLabel('跳转页码')
    await pageInput.fill('1')
    await pageInput.press('Enter')
    await expect(indicator).toHaveText('第 1 / 3 页')

    await page.getByRole('button', { name: '批注', exact: true }).click()
    const annotationPanel = page.getByRole('region', { name: '批注列表' })
    await expect(annotationPanel).toContainText('第 3 页')
    await expect(annotationPanel).toContainText('第三页批注内容')
    await annotationPanel.getByRole('button', { name: '跳回原文' }).click()
    await expect(indicator).toHaveText('第 3 / 3 页')
    await expect(page.locator('[data-pdf-marks-page="2"] [data-mark-kind="note"]')).toBeVisible()
  } finally {
    await firstApp.close()
  }

  // 第二次启动：验证批注和书签冷重启持久保留，并导入扫描型 PDF 验证搜索无 OCR 降级
  const secondApp = await launchApp(userData, scanPdf)
  try {
    const page = await secondApp.firstWindow()
    await page.getByRole('heading', { name: 'CongRead', exact: true }).waitFor()

    // 验证 outline PDF 重启后仍保留书签与批注
    await page.getByRole('button', { name: '打开《harbor-outline》' }).click()
    await expect(page.getByTestId('pdf-page-indicator')).toHaveText('第 3 / 3 页')
    await expect(page.locator('[data-pdf-marks-page="2"] [data-mark-kind="note"]')).toBeVisible()

    await page.getByRole('button', { name: '书签', exact: true }).click()
    const bookmarkPanel = page.getByRole('region', { name: '书签列表' })
    await expect(bookmarkPanel.getByRole('button', { name: /跳转到书签/ })).toContainText('第 3 页')
    await bookmarkPanel.getByRole('button', { name: /删除书签/ }).click()
    await expect(bookmarkPanel).toContainText('还没有书签。')
    await bookmarkPanel.getByRole('button', { name: '关闭书签' }).click()

    // 返回书架导入扫描型 PDF 并验证搜索降级提示
    await page.getByRole('button', { name: /书架/ }).click()
    await page.getByRole('button', { name: '导入电子书' }).click()
    await page.getByRole('button', { name: '打开《harbor-scan》' }).click()
    await expect(page.getByTestId('pdf-page-indicator')).toHaveText('第 1 / 1 页')
    await expect(page.getByTestId('pdf-scanned-notice')).toContainText('不提供 OCR')
    await expect(page.locator('[data-page-index="0"]')).toHaveAttribute('data-has-text', 'false')
    await expect(page.locator('.pdf-text-run')).toHaveCount(0)
    await page.screenshot({ path: path.join(root, 'out/q21-04/scan.png') })

    await page.getByRole('button', { name: '搜索', exact: true }).click()
    const searchPanel = page.getByRole('region', { name: '书内搜索' })
    await expect(searchPanel.getByRole('status', { name: '搜索状态' })).toContainText('扫描件')
    await expect(searchPanel.getByRole('status', { name: '搜索状态' })).toContainText('不提供 OCR')
    await expect(searchPanel.getByLabel('搜索正文')).toHaveCount(0)
    await page.screenshot({ path: path.join(root, 'out/q21-04/search.png') })

    await page.getByRole('button', { name: /书架/ }).click()
    await expect.poll(() => page.workers().some(worker => worker.url().includes('pdf.worker'))).toBe(false)
  } finally {
    await secondApp.close()
  }
})
