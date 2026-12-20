import { expect, test } from '@playwright/test'
import path from 'node:path'
import {
  captureMainSample,
  launchStabilityApp,
  median,
  prepareStabilityFixtures,
  STABILITY_CONFIG,
  startMainSampler,
  waitForBackgroundIdle,
} from './stability-helpers'

test('Q08-01 固定采样频率与三格式夹具，记录空闲初始资源基线', async ({}, info) => {
  test.setTimeout(90_000)
  const profile = info.outputPath('profile')
  const booksDir = info.outputPath('books')
  const { txtPath, epubPath, pdfPath } = await prepareStabilityFixtures(booksDir)

  const { app, page } = await launchStabilityApp(profile)
  try {
    await app.evaluate(({ dialog }, paths) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: paths })) as typeof dialog.showOpenDialog
    }, [txtPath, epubPath, pdfPath])

    await page.getByRole('button', { name: '选择电子书' }).click()
    await expect(page.getByText('已导入 3 本，重复 0 本，失败 0 本，取消 0 本。')).toBeVisible({ timeout: 30_000 })
    await page.getByRole('button', { name: '关闭结果' }).click()

    const rendererIdle = await waitForBackgroundIdle(page, STABILITY_CONFIG.settleDurationMs)
    const samples = []
    for (let i = 0; i < STABILITY_CONFIG.baselineSampleCount; i++) {
      samples.push(await captureMainSample(app))
      if (i + 1 < STABILITY_CONFIG.baselineSampleCount) {
        await new Promise(done => setTimeout(done, STABILITY_CONFIG.sampleIntervalMs))
      }
    }

    const baseline = {
      config: STABILITY_CONFIG,
      workingSetMedianKiB: median(samples.map(s => s.workingSetKiB)),
      workingSetMaxKiB: Math.max(...samples.map(s => s.workingSetKiB)),
      mainRssMedianKiB: median(samples.map(s => s.mainRssKiB)),
      mainHeapMedianKiB: median(samples.map(s => s.mainHeapUsedKiB)),
      processCount: samples.at(-1)!.processCount,
      windowCount: samples.at(-1)!.windowCount,
      powerMonitorListeners: {
        suspend: samples.at(-1)!.powerMonitorSuspendListeners,
        resume: samples.at(-1)!.powerMonitorResumeListeners,
        lock: samples.at(-1)!.powerMonitorLockListeners,
        unlock: samples.at(-1)!.powerMonitorUnlockListeners,
      },
      rendererIdle,
    }
    console.log('Q08-01_BASELINE=' + JSON.stringify(baseline))

    expect(baseline.workingSetMedianKiB).toBeGreaterThan(0)
    expect(baseline.windowCount).toBe(1)
    expect(baseline.rendererIdle.activeTaskCount).toBe(0)
    expect(baseline.powerMonitorListeners).toEqual({ suspend: 0, resume: 0, lock: 0, unlock: 0 })
    expect(path.basename(txtPath)).toBe('stability-txt.txt')
  } finally {
    await app.close()
  }
})

test('Q08-02 长时滚动记录内存趋势与最后阅读位置（含重启续读与千页 PDF 遍历）', async ({}, info) => {
  test.setTimeout(150_000)
  const profile = info.outputPath('profile')
  const booksDir = info.outputPath('books')
  const { txtPath, epubPath, pdfPath } = await prepareStabilityFixtures(booksDir)

  let savedTxtAnchor = 0
  let savedTxtParagraph = ''
  let savedPdfPage = 0

  const first = await launchStabilityApp(profile)
  try {
    const { app, page } = first
    await app.evaluate(({ dialog }, paths) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: paths })) as typeof dialog.showOpenDialog
    }, [txtPath, epubPath, pdfPath])
    await page.getByRole('button', { name: '选择电子书' }).click()
    await expect(page.getByText('已导入 3 本，重复 0 本，失败 0 本，取消 0 本。')).toBeVisible({ timeout: 30_000 })
    await page.getByRole('button', { name: '关闭结果' }).click()
    await waitForBackgroundIdle(page, 1_500)

    await page.getByRole('button', { name: '打开《stability-txt》' }).click()
    const reader = page.getByTestId('reader-scroll')
    await expect(reader).toBeVisible()

    const sampler = await startMainSampler(app, STABILITY_CONFIG.sampleIntervalMs)
    const domSnapshots: number[] = []

    // 70 步向下滚动 + 20 步向上回滚 + 15 步分页翻页 + 15 步切回滚动继续下行（共 120 步）
    for (let step = 0; step < 70; step += 1) {
      await reader.press('PageDown')
      if (step % 15 === 0) {
        domSnapshots.push(await page.evaluate(() => document.getElementsByTagName('*').length))
      }
    }
    for (let step = 0; step < 20; step += 1) {
      await reader.press('PageUp')
    }
    await page.getByRole('button', { name: '排版', exact: true }).click()
    await page.getByRole('radio', { name: '左右分页' }).click()
    await page.keyboard.press('Escape')
    const nextBtn = page.getByRole('button', { name: '下一页', exact: true })
    await expect(nextBtn).toBeEnabled()
    for (let step = 0; step < 15; step += 1) {
      await nextBtn.click()
    }
    await page.getByRole('button', { name: '排版', exact: true }).click()
    await page.getByRole('radio', { name: '纵向滚动' }).click()
    await page.keyboard.press('Escape')
    for (let step = 0; step < 15; step += 1) {
      await reader.press('PageDown')
    }
    domSnapshots.push(await page.evaluate(() => document.getElementsByTagName('*').length))

    // 记录滚动结束后视口内首段文字并等待防抖落盘
    await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
    savedTxtParagraph = await page.evaluate(() => {
      const scroller = document.querySelector('[data-testid="reader-scroll"]')
      if (!scroller) return ''
      const box = scroller.getBoundingClientRect()
      const row = Array.from(scroller.querySelectorAll('.text-block')).find(node => {
        const rect = node.getBoundingClientRect()
        return rect.top + rect.height / 2 >= box.top && rect.bottom <= box.bottom && (node.textContent?.trim().length ?? 0) > 0
      })
      return row?.textContent?.trim() ?? ''
    })
    expect(savedTxtParagraph).toContain('海风翻动书页')

    await page.getByRole('button', { name: '书架', exact: true }).click()
    await expect(page.getByRole('button', { name: '打开《stability-txt》' })).toBeVisible()

    // 遍历千页 PDF 连续滚动与多段跳页，验证页文本缓存受限且最后页可保存
    await page.getByRole('button', { name: '打开《stability-pdf》' }).click()
    const pdfIndicator = page.getByTestId('pdf-page-indicator')
    await expect(pdfIndicator).toHaveText('第 1 / 1000 页')
    const pageInput = page.getByLabel('跳转页码')
    for (const targetPage of [25, 80, 160, 320, 500, 740, 888]) {
      await pageInput.fill(String(targetPage))
      await pageInput.press('Enter')
      await expect(pdfIndicator).toHaveText(`第 ${targetPage} / 1000 页`)
    }
    savedPdfPage = 888
    await page.getByRole('button', { name: '书架', exact: true }).click()
    await waitForBackgroundIdle(page, STABILITY_CONFIG.settleDurationMs)

    const samples = await sampler.evaluate(finish => finish())
    const books = await page.evaluate(() => window.congRead.listBooks())
    if (!books.ok) throw new Error('listBooks failed')
    const txtBook = books.value.find(b => b.title === 'stability-txt')!
    const pdfBook = books.value.find(b => b.title === 'stability-pdf')!
    savedTxtAnchor = txtBook.progress.anchorOffset
    expect(savedTxtAnchor).toBeGreaterThan(0)
    expect(pdfBook.progress.locator).toMatchObject({ format: 'pdf', pageIndex: savedPdfPage - 1 })

    const third = Math.max(1, Math.floor(samples.length / 3))
    const earlyMedianKiB = median(samples.slice(0, third).map(s => s.workingSetKiB))
    const midMedianKiB = median(samples.slice(third, third * 2).map(s => s.workingSetKiB))
    const lateMedianKiB = median(samples.slice(third * 2).map(s => s.workingSetKiB))
    const maxDomNodes = Math.max(...domSnapshots)
    const report = {
      sampleCount: samples.length,
      earlyMedianKiB,
      midMedianKiB,
      lateMedianKiB,
      peakKiB: Math.max(...samples.map(s => s.workingSetKiB)),
      mainHeapEndKiB: samples.at(-1)!.mainHeapUsedKiB,
      maxDomNodes,
      savedTxtAnchor,
      savedPdfPage,
    }
    console.log('Q08-02_SCROLL=' + JSON.stringify(report))

    expect(samples.length).toBeGreaterThanOrEqual(8)
    expect(maxDomNodes).toBeLessThan(400)
    // 末段中位数不发生无界失控膨胀（相对首段增幅 < 300 MiB，兼容 PDF 工作线程常驻）
    expect(lateMedianKiB - earlyMedianKiB).toBeLessThan(300 * 1024)
  } finally {
    await first.app.close()
  }

  // 重启验证 TXT 与 PDF 最后阅读位置精准续读
  const second = await launchStabilityApp(profile)
  try {
    const { page } = second
    const books = await page.evaluate(() => window.congRead.listBooks())
    if (!books.ok) throw new Error('listBooks after restart failed')
    const txtBook = books.value.find(b => b.title === 'stability-txt')!
    expect(txtBook.progress.anchorOffset).toBe(savedTxtAnchor)

    await page.getByRole('button', { name: '打开《stability-txt》' }).click()
    await expect(page.getByTestId('reader-scroll').getByText(savedTxtParagraph, { exact: true })).toBeInViewport({ timeout: 10_000 })
    await page.getByRole('button', { name: '书架', exact: true }).click()

    await page.getByRole('button', { name: '打开《stability-pdf》' }).click()
    await expect(page.getByTestId('pdf-page-indicator')).toHaveText(`第 ${savedPdfPage} / 1000 页`, { timeout: 10_000 })
  } finally {
    await second.app.close()
  }
})
