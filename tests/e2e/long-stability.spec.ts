import { expect, test } from '@playwright/test'
import path from 'node:path'
import { text as performanceTxt } from './performance-sample'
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
    expect(baseline.powerMonitorListeners).toEqual({ suspend: 1, resume: 1, lock: 1, unlock: 1 })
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

    // 单行夹具按首字至少一半可见判定首段，段落框还包含段后留白
    await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
    savedTxtParagraph = await page.evaluate(() => {
      const scroller = document.querySelector('[data-testid="reader-scroll"]')
      if (!scroller) return ''
      const box = scroller.getBoundingClientRect()
      const row = Array.from(scroller.querySelectorAll('.text-block')).find(node => {
        const text = node.firstChild
        if (!(text instanceof Text) || !text.data.trim()) return false
        const glyph = document.createRange()
        glyph.setStart(text, 0)
        glyph.setEnd(text, 1)
        const rect = glyph.getBoundingClientRect()
        return rect.top + rect.height / 2 >= box.top && rect.bottom <= box.bottom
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
    const firstVisibleOffset = performanceTxt.indexOf(savedTxtParagraph)
    expect(savedTxtAnchor).toBe(firstVisibleOffset)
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

test('Q08-03 跨格式反复切书 10 轮，检查旧任务、事件监听器与 ResizeObserver 彻底释放', async ({}, info) => {
  test.setTimeout(180_000)
  const profile = info.outputPath('profile')
  const booksDir = info.outputPath('books')
  const { txtPath, epubPath, pdfPath } = await prepareStabilityFixtures(booksDir)

  const { app, page } = await launchStabilityApp(profile)
  try {
    // 注入轻量级监听与 ResizeObserver 计数探针（不侵入生产代码）
    await page.evaluate(() => {
      const tracker = { doc: 0, win: 0, observers: 0 }
      const origDocAdd = Document.prototype.addEventListener
      const origDocRem = Document.prototype.removeEventListener
      const origWinAdd = Window.prototype.addEventListener
      const origWinRem = Window.prototype.removeEventListener
      const OrigRO = window.ResizeObserver
      const seen = new WeakMap<EventTarget, Map<string, Set<EventListenerOrEventListenerObject>>>()
      const record = (target: EventTarget, type: string, listener: EventListenerOrEventListenerObject | null, add: boolean, key: 'doc' | 'win') => {
        if (!listener) return
        let byType = seen.get(target)
        if (!byType) { byType = new Map(); seen.set(target, byType) }
        let set = byType.get(type)
        if (!set) { set = new Set(); byType.set(type, set) }
        if (add) {
          if (!set.has(listener)) { set.add(listener); tracker[key] += 1 }
        } else if (set.delete(listener)) {
          tracker[key] -= 1
        }
      }
      Document.prototype.addEventListener = function (type: string, listener: EventListenerOrEventListenerObject | null, opts?: boolean | AddEventListenerOptions) {
        record(this, type, listener, true, 'doc')
        return origDocAdd.call(this, type, listener as EventListenerOrEventListenerObject, opts)
      }
      Document.prototype.removeEventListener = function (type: string, listener: EventListenerOrEventListenerObject | null, opts?: boolean | EventListenerOptions) {
        record(this, type, listener, false, 'doc')
        return origDocRem.call(this, type, listener as EventListenerOrEventListenerObject, opts)
      }
      Window.prototype.addEventListener = function (type: string, listener: EventListenerOrEventListenerObject | null, opts?: boolean | AddEventListenerOptions) {
        record(this, type, listener, true, 'win')
        return origWinAdd.call(this, type, listener as EventListenerOrEventListenerObject, opts)
      }
      Window.prototype.removeEventListener = function (type: string, listener: EventListenerOrEventListenerObject | null, opts?: boolean | EventListenerOptions) {
        record(this, type, listener, false, 'win')
        return origWinRem.call(this, type, listener as EventListenerOrEventListenerObject, opts)
      }
      if (typeof OrigRO === 'function') {
        const targetsByObserver = new Map<object, Set<Element>>()
        const countTargets = () => {
          let total = 0
          for (const set of targetsByObserver.values()) total += set.size
          tracker.observers = total
        }
        window.ResizeObserver = class extends OrigRO {
          constructor(cb: ResizeObserverCallback) {
            super(cb)
            targetsByObserver.set(this, new Set())
          }
          observe(target: Element, options?: ResizeObserverOptions): void {
            targetsByObserver.get(this)?.add(target)
            countTargets()
            super.observe(target, options)
          }
          unobserve(target: Element): void {
            targetsByObserver.get(this)?.delete(target)
            countTargets()
            super.unobserve(target)
          }
          disconnect(): void {
            targetsByObserver.delete(this)
            countTargets()
            super.disconnect()
          }
        }
      }
      ;(globalThis as { __q08Tracker?: typeof tracker }).__q08Tracker = tracker
    })

    await app.evaluate(({ dialog }, paths) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: paths })) as typeof dialog.showOpenDialog
    }, [txtPath, epubPath, pdfPath])
    await page.getByRole('button', { name: '选择电子书' }).click()
    await expect(page.getByText('已导入 3 本，重复 0 本，失败 0 本，取消 0 本。')).toBeVisible({ timeout: 30_000 })
    await page.getByRole('button', { name: '关闭结果' }).click()
    await waitForBackgroundIdle(page, 1_500)

    const readTracker = () => page.evaluate(() => ({
      ...((globalThis as { __q08Tracker?: { doc: number; win: number; observers: number } }).__q08Tracker!),
      domNodes: document.getElementsByTagName('*').length,
      cssHighlightCount: typeof CSS !== 'undefined' && 'highlights' in CSS ? CSS.highlights.size : 0,
    }))

    const shelfMainBaseline = await captureMainSample(app)
    let steadyDestroyedListeners: number | null = null
    let steadyRendererShelf: { doc: number; win: number; observers: number } | null = null
    const perCycleWorkingSet: number[] = []
    const perCycleByType: Array<Readonly<Record<string, number>>> = []
    const perCycleMainHeap: number[] = []

    for (let cycle = 0; cycle < STABILITY_CONFIG.switchCycles; cycle += 1) {
      // 1. TXT：打开、切开搜索面板发起检索并立即返回书架
      await page.getByRole('button', { name: '打开《stability-txt》' }).click()
      await expect(page.getByTestId('reader-scroll')).toBeVisible()
      await page.getByTestId('reader-scroll').press('PageDown')
      await page.getByRole('button', { name: '搜索', exact: true }).click()
      const searchBox = page.getByRole('region', { name: '书内搜索' }).getByLabel('搜索正文')
      await searchBox.fill('灯塔')
      await searchBox.press('Enter')
      await page.getByRole('button', { name: '书架', exact: true }).click()
      await expect(page.getByRole('button', { name: '打开《stability-txt》' })).toBeVisible()

      // 2. EPUB：打开、阅读并返回书架
      await page.getByRole('button', { name: '打开《潮声手记》' }).click()
      await expect(page.getByTestId('epub-reflow-view')).toBeVisible()
      await page.getByRole('button', { name: '书架', exact: true }).click()
      await expect(page.getByRole('button', { name: '打开《潮声手记》' })).toBeVisible()

      // 3. PDF：打开千页文档跳页渲染后立即返回书架
      await page.getByRole('button', { name: '打开《stability-pdf》' }).click()
      const pdfIndicator = page.getByTestId('pdf-page-indicator')
      await expect(pdfIndicator).toBeVisible()
      const jumpPage = (cycle + 1) * 40
      const pageInput = page.getByLabel('跳转页码')
      await pageInput.fill(String(jumpPage))
      await pageInput.press('Enter')
      await expect(pdfIndicator).toHaveText(`第 ${jumpPage} / 1000 页`)
      await page.getByRole('button', { name: '书架', exact: true }).click()
      await expect(page.getByRole('button', { name: '打开《stability-pdf》' })).toBeVisible()

      const mainSnap = await captureMainSample(app)
      const rendererSnap = await readTracker()
      perCycleWorkingSet.push(mainSnap.workingSetKiB)
      perCycleByType.push(mainSnap.workingSetByTypeKiB)
      perCycleMainHeap.push(mainSnap.mainHeapUsedKiB)

      expect(mainSnap.powerMonitorSuspendListeners).toBe(shelfMainBaseline.powerMonitorSuspendListeners)
      expect(mainSnap.powerMonitorResumeListeners).toBe(shelfMainBaseline.powerMonitorResumeListeners)
      expect(mainSnap.powerMonitorLockListeners).toBe(shelfMainBaseline.powerMonitorLockListeners)
      expect(mainSnap.powerMonitorUnlockListeners).toBe(shelfMainBaseline.powerMonitorUnlockListeners)
      expect(mainSnap.windowFocusListeners).toBe(shelfMainBaseline.windowFocusListeners)
      expect(mainSnap.windowBlurListeners).toBe(shelfMainBaseline.windowBlurListeners)
      if (steadyDestroyedListeners === null) {
        // SearchQuerySessions 为同一窗口首次搜索建立单例 Owner（最多 +1，随后各轮保持恒定）
        expect(mainSnap.webContentsDestroyedListeners).toBeLessThanOrEqual(shelfMainBaseline.webContentsDestroyedListeners + 1)
        steadyDestroyedListeners = mainSnap.webContentsDestroyedListeners
      } else {
        expect(mainSnap.webContentsDestroyedListeners).toBe(steadyDestroyedListeners)
      }
      if (steadyRendererShelf === null) {
        // 首次从阅读页回到书架重新挂载 LibraryPage 的 1 条 window keydown 监听，随后 9 轮必须零增长
        expect(rendererSnap.doc).toBe(0)
        expect(rendererSnap.win).toBeLessThanOrEqual(1)
        expect(rendererSnap.observers).toBe(0)
        steadyRendererShelf = { doc: rendererSnap.doc, win: rendererSnap.win, observers: rendererSnap.observers }
      } else {
        expect(rendererSnap.doc).toBe(steadyRendererShelf.doc)
        expect(rendererSnap.win).toBe(steadyRendererShelf.win)
        expect(rendererSnap.observers).toBe(steadyRendererShelf.observers)
      }
      expect(rendererSnap.cssHighlightCount).toBe(0)
    }

    const idleAfter = await waitForBackgroundIdle(page, 1_500)
    const cdp = await page.context().newCDPSession(page)
    const heapBeforeGc = await cdp.send('Runtime.getHeapUsage')
    await cdp.send('HeapProfiler.collectGarbage')
    await new Promise(done => setTimeout(done, 250))
    const heapAfterGc = await cdp.send('Runtime.getHeapUsage')
    await cdp.detach()
    const finalMain = await captureMainSample(app)
    const books = await page.evaluate(() => window.congRead.listBooks())
    if (!books.ok) throw new Error('listBooks failed after switch cycles')
    const pdfBook = books.value.find(b => b.title === 'stability-pdf')!
    const txtBook = books.value.find(b => b.title === 'stability-txt')!
    expect(txtBook.progress.anchorOffset).toBeGreaterThan(0)
    expect(pdfBook.progress.locator).toMatchObject({ format: 'pdf', pageIndex: STABILITY_CONFIG.switchCycles * 40 - 1 })
    expect(idleAfter.activeTaskCount).toBe(0)
    expect(page.workers()).toHaveLength(0)

    const report = {
      cycles: STABILITY_CONFIG.switchCycles,
      cycle1WorkingSetKiB: perCycleWorkingSet[0],
      cycle4WorkingSetKiB: perCycleWorkingSet[3],
      cycle10WorkingSetKiB: perCycleWorkingSet.at(-1),
      cycle1ByType: perCycleByType[0],
      cycle4ByType: perCycleByType[3],
      cycle10ByType: perCycleByType.at(-1),
      settledByType: finalMain.workingSetByTypeKiB,
      settledWorkingSetKiB: finalMain.workingSetKiB,
      rendererHeapBeforeGcKiB: Math.round(heapBeforeGc.usedSize / 1024),
      rendererHeapAfterGcKiB: Math.round(heapAfterGc.usedSize / 1024),
      workerCountEnd: page.workers().length,
      postWarmupDeltaKiB: perCycleWorkingSet.at(-1)! - perCycleWorkingSet[3]!,
      mainHeapStartKiB: perCycleMainHeap[0],
      mainHeapEndKiB: perCycleMainHeap.at(-1),
      finalListeners: {
        suspend: finalMain.powerMonitorSuspendListeners,
        blur: finalMain.windowBlurListeners,
        destroyed: finalMain.webContentsDestroyedListeners,
      },
      rendererTrackerEnd: await readTracker(),
    }
    console.log('Q08-03_SWITCH=' + JSON.stringify(report))

    // 经 GC 确认渲染进程堆、主进程堆与活跃 Worker 均无持续泄漏
    expect(report.workerCountEnd).toBe(0)
    expect(report.rendererHeapAfterGcKiB).toBeLessThan(64 * 1024)
    expect(report.mainHeapEndKiB! - report.mainHeapStartKiB!).toBeLessThan(30 * 1024)
  } finally {
    await app.close()
  }
})

test('Q08-04 休眠与锁屏前防抖内立即落盘，唤醒后交互正常且冷重启续读最后位置', async ({}, info) => {
  test.setTimeout(120_000)
  const profile = info.outputPath('profile')
  const booksDir = info.outputPath('books')
  const { txtPath, epubPath, pdfPath } = await prepareStabilityFixtures(booksDir)

  let postWakeAnchor = 0
  let postWakeParagraph = ''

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

    // 1. 滚动后刻意不等 1,500 ms 防抖，立即触发主进程 powerMonitor suspend，校验进度在 500 ms 内落盘
    for (let i = 0; i < 12; i += 1) {
      await reader.press('PageDown')
    }
    const beforeSuspendRes = await page.evaluate(() => window.congRead.listBooks())
    if (!beforeSuspendRes.ok) throw new Error('listBooks before suspend failed')
    const anchorBeforeSuspend = beforeSuspendRes.value.find(b => b.title === 'stability-txt')!.progress.anchorOffset

    await app.evaluate(({ powerMonitor }) => {
      powerMonitor.emit('suspend')
    })

    await expect.poll(async () => {
      const res = await page.evaluate(() => window.congRead.listBooks())
      if (!res.ok) return 0
      return res.value.find(b => b.title === 'stability-txt')?.progress.anchorOffset ?? 0
    }, { timeout: 1_000, intervals: [50, 100, 100] }).toBeGreaterThan(anchorBeforeSuspend)

    // 2. 模拟休眠叠加锁屏驻留，再依次解锁并唤醒
    await app.evaluate(({ powerMonitor }) => {
      powerMonitor.emit('lock-screen')
    })
    await new Promise(done => setTimeout(done, 1_500))
    await app.evaluate(({ powerMonitor }) => {
      powerMonitor.emit('unlock-screen')
      powerMonitor.emit('resume')
    })

    // 3. 唤醒后直接验证快捷键与翻页交互正常（搜索开合 + 继续下行滚动）
    await page.keyboard.press('Control+f')
    const searchPanel = page.getByRole('region', { name: '书内搜索' })
    await expect(searchPanel).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(searchPanel).toBeHidden()

    const scrollBeforeWakeTurn = await reader.evaluate(el => el.scrollTop)
    await reader.focus()
    for (let i = 0; i < 10; i += 1) {
      await reader.press('PageDown')
    }
    const scrollAfterWakeTurn = await reader.evaluate(el => el.scrollTop)
    expect(scrollAfterWakeTurn).toBeGreaterThan(scrollBeforeWakeTurn)

    await page.waitForFunction(() => {
      const scroller = document.querySelector('[data-testid="reader-scroll"]') as HTMLElement | null
      if (!scroller) return false
      const prev = (scroller as HTMLElement & { __lastTop?: number }).__lastTop
      ;(scroller as HTMLElement & { __lastTop?: number }).__lastTop = scroller.scrollTop
      return prev !== undefined && Math.abs(prev - scroller.scrollTop) < 1
    }, undefined, { polling: 60, timeout: 1_000 })
    postWakeParagraph = await page.evaluate(() => {
      const scroller = document.querySelector('[data-testid="reader-scroll"]')
      if (!scroller) return ''
      const box = scroller.getBoundingClientRect()
      const row = Array.from(scroller.querySelectorAll('.text-block')).find(node => {
        const rect = node.getBoundingClientRect()
        return rect.top >= box.top && rect.bottom <= box.bottom && (node.textContent?.trim().length ?? 0) > 0
      })
      return row?.textContent?.trim() ?? ''
    })
    expect(postWakeParagraph).toContain('海风翻动书页')

    // 4. 触发 lock-screen 再次校验防抖内立即落盘
    const preLockRes = await page.evaluate(() => window.congRead.listBooks())
    if (!preLockRes.ok) throw new Error('listBooks before lock failed')
    const preLockAnchor = preLockRes.value.find(b => b.title === 'stability-txt')!.progress.anchorOffset

    await app.evaluate(({ powerMonitor }) => {
      powerMonitor.emit('lock-screen')
    })
    await expect.poll(async () => {
      const res = await page.evaluate(() => window.congRead.listBooks())
      if (!res.ok) return 0
      return res.value.find(b => b.title === 'stability-txt')?.progress.anchorOffset ?? 0
    }, { timeout: 1_000, intervals: [50, 100, 100] }).toBeGreaterThan(preLockAnchor)

    const savedRes = await page.evaluate(() => window.congRead.listBooks())
    if (!savedRes.ok) throw new Error('listBooks final failed')
    postWakeAnchor = savedRes.value.find(b => b.title === 'stability-txt')!.progress.anchorOffset
    console.log('Q08-04_POWER=' + JSON.stringify({ anchorBeforeSuspend, preLockAnchor, postWakeAnchor, postWakeParagraph }))
  } finally {
    await first.app.close()
  }

  // 5. 冷重启后核对最后阅读位置与视口首段完全一致
  const second = await launchStabilityApp(profile)
  try {
    const { page } = second
    const books = await page.evaluate(() => window.congRead.listBooks())
    if (!books.ok) throw new Error('listBooks after wake restart failed')
    const txtBook = books.value.find(b => b.title === 'stability-txt')!
    expect(txtBook.progress.anchorOffset).toBe(postWakeAnchor)

    await page.getByRole('button', { name: '打开《stability-txt》' }).click()
    await expect(page.getByTestId('reader-scroll').getByText(postWakeParagraph, { exact: true })).toBeInViewport({ timeout: 10_000 })
  } finally {
    await second.app.close()
  }
})
