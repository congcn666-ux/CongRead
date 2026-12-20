import { _electron as electron, expect, test, type TestInfo } from '@playwright/test'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { assemblePdf, minimalPdf } from '../fixtures/pdf/minimal'
import { pdfCases, pdfFixture } from '../fixtures/pdf'

const root = path.resolve(__dirname, '../..')
const packaged = process.env.CONGREAD_E2E_PACKAGED === '1'

function launchPdfApp(info: TestInfo) {
  return electron.launch({
    executablePath: packaged ? path.join(root, 'out', 'CongRead-win32-x64', 'CongRead.exe') : require('electron') as string,
    args: packaged ? [] : [root],
    env: { ...process.env, CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: info.outputPath('profile') },
  })
}

test('损坏 PDF 加载失败后无需等待阅读页卸载即可释放工作线程', async ({}, info) => {
  const app = await launchPdfApp(info)
  try {
    const page = await app.firstWindow()
    const result = await page.evaluate(async source => {
      const url = new URL('./pdf-engine.js', location.href)
      const engine: typeof import('../../src/renderer/features/pdf/engine') = await import(url.href)
      const session = engine.openPdf(new TextEncoder().encode(source))
      return session.ready.then(() => 'unexpected', error => error.code)
    }, pdfFixture('damaged'))
    expect(result).toBe('INVALID_CONTENT')
    await expect.poll(() => page.workers().filter(w => w.url().includes('pdf.worker')).length).toBe(0)
  } finally { await app.close() }
})

test('PDF.js 在独立本地 worker 解析文字并渲染画布，关闭后释放线程', async ({}, info) => {
  const app = await launchPdfApp(info)
  try {
    const page = await app.firstWindow()
    const runtime = await app.evaluate(({ app, BrowserWindow }) => ({
      asar: app.getAppPath().endsWith('app.asar'), packaged: app.isPackaged,
      platform: process.platform, arch: process.arch, electron: process.versions.electron,
      focused: BrowserWindow.getAllWindows()[0]!.isFocused(),
    }))
    expect(runtime).toEqual({ asar: packaged, packaged, platform: 'win32', arch: 'x64', electron: expect.stringMatching(/^44\./), focused: false })
    const workers: string[] = []
    page.on('worker', worker => workers.push(worker.url()))
    const external: string[] = []
    page.on('request', request => {
      if (/^https?:/.test(request.url())) external.push(request.url())
    })
    const license = await app.evaluate(({ app }) => {
      const fs = process.getBuiltinModule('fs')
      return fs.readFileSync(app.getAppPath() + '/.vite/renderer/main_window/licenses/pdfjs-dist.txt', 'utf8')
    })
    expect(license).toBe(readFileSync(path.join(root, 'node_modules/pdfjs-dist/LICENSE'), 'utf8'))
    const result = await page.evaluate(async source => {
      const url = new URL('./pdf-engine.js', location.href)
      const engine: typeof import('../../src/renderer/features/pdf/engine') = await import(url.href)
      const bytes = new TextEncoder().encode(source)
      const session = engine.openPdf(bytes)
      try {
        const doc = await session.ready
        const first = await doc.getPage(1)
        const text = await first.getTextContent()
        const viewport = first.getViewport({ scale: 1 })
        const canvas = document.createElement('canvas')
        canvas.width = viewport.width
        canvas.height = viewport.height
        await first.render({ canvas, viewport }).promise
        return {
          version: engine.pdfEngineVersion, pages: doc.numPages, size: [canvas.width, canvas.height],
          text: text.items.map(item => 'str' in item ? item.str : '').join(''),
          pixel: Array.from(canvas.getContext('2d')!.getImageData(20, 70, 1, 1).data),
          retained: new TextDecoder().decode(bytes) === source,
        }
      } finally { await session.close() }
    }, minimalPdf())
    expect(result).toEqual({ version: '6.5.438', pages: 1, size: [180, 100], text: 'CongRead PDF', pixel: [255, 0, 0, 255], retained: true })
    expect(workers.filter(url => /^file:.*\/assets\/pdf\.worker\.min-[\w-]+\.mjs$/.test(url))).toHaveLength(1)
    await expect.poll(() => page.workers().some(worker => worker.url().includes('pdf.worker'))).toBe(false)
    expect(external).toEqual([])
  } finally { await app.close() }
})

test('自建 PDF 样本在真实引擎中具备声明的内容、版式和异常特征', async ({}, info) => {
  const app = await launchPdfApp(info)
  try {
    const page = await app.firstWindow()
    for (const kind of pdfCases) await test.step(kind, async () => {
      const result = await page.evaluate(async ({ source, kind }) => {
        const url = new URL('./pdf-engine.js', location.href)
        const engine: typeof import('../../src/renderer/features/pdf/engine') = await import(url.href)
        const session = engine.openPdf(new TextEncoder().encode(source))
        try {
          const doc = await session.ready
          const first = await doc.getPage(1)
          const viewport = first.getViewport({ scale: 1 })
          const canvas = document.createElement('canvas')
          canvas.width = viewport.width
          canvas.height = viewport.height
          await first.render({ canvas, viewport }).promise
          const pixel = (x: number, y: number) => [...canvas.getContext('2d')!.getImageData(x, y, 1, 1).data]
          const text = async (index: number) => {
            const content = await (await doc.getPage(index)).getTextContent()
            return content.items.map(item => 'str' in item ? item.str : '').join('')
          }
          const outline = await doc.getOutline()
          const destinations = []
          for (const item of (outline ?? []).flatMap(item => [item, ...item.items])) {
            if (!Array.isArray(item.dest)) throw new Error('样本目录缺少直接目标')
            destinations.push([item.title, await doc.getPageIndex(item.dest[0])])
          }
          const scripts = await doc.getJSActions()
          return {
            pages: doc.numPages, first: await text(1), last: await text(doc.numPages),
            middle: kind === 'large' ? await text(500) : null,
            rotation: first.rotate, size: [canvas.width, canvas.height],
            ink: pixel(23, 51), blank: pixel(43, 42), scan: pixel(40, 27),
            destinations, roots: outline?.length, metadata: (await doc.getMetadata()).info,
            scripts: scripts ? [...scripts.values()].flat() : [],
            executed: 'congReadPdfMarker' in globalThis,
          }
        } catch (error) {
          if (kind !== 'damaged') throw error
          return { error: (error as Error).name, code: (error as { code: string }).code }
        } finally { await session.close() }
      }, { kind, source: pdfFixture(kind) })
      switch (kind) {
        case 'text': expect(result).toMatchObject({ first: 'CongRead PDF', pages: 1 }); break
        case 'scan': expect(result).toMatchObject({ first: '', scan: [0, 0, 0, 255], blank: [255, 255, 255, 255] }); break
        case 'outline': expect(result).toMatchObject({
          pages: 3, roots: 2, destinations: [['Harbor', 0], ['Pier', 1], ['Return', 2]],
          metadata: { Title: 'CongRead outline', Author: 'CongRead Fixtures' },
        }); break
        case 'embedded': expect(result).toMatchObject({ first: 'C', ink: [0, 0, 255, 255], blank: [255, 255, 255, 255] }); break
        case 'rotated': expect(result).toMatchObject({ rotation: 90, size: [100, 180] }); break
        case 'large': expect(result).toMatchObject({ pages: 1000, first: 'Page 1', middle: 'Page 500', last: 'Page 1000' }); break
        case 'damaged': expect(result).toEqual({ error: 'PdfError', code: 'INVALID_CONTENT' }); break
        case 'script': expect(result).toMatchObject({ scripts: ['globalThis.congReadPdfMarker = 1;'], executed: false }); break
      }
    })
    await expect.poll(() => page.workers().some(worker => worker.url().includes('pdf.worker'))).toBe(false)
  } finally { await app.close() }
})

test('PDF 摘要保留层级与零基页码，损坏文档映射稳定错误并释放工作线程', async ({}, info) => {
  const app = await launchPdfApp(info)
  try {
    const page = await app.firstWindow()
    const inspect = (source: string) => page.evaluate(async source => {
      const url = new URL('./pdf-engine.js', location.href)
      const engine: typeof import('../../src/renderer/features/pdf/engine') = await import(url.href)
      try {
        return await engine.inspectPdf(new TextEncoder().encode(source))
      } catch (error) {
        return { code: (error as { code: string }).code, message: (error as Error).message }
      }
    }, source)
    expect(await inspect(pdfFixture('outline'))).toEqual({
      pageCount: 3, title: 'CongRead outline', author: 'CongRead Fixtures', description: null,
      outlineTruncated: false,
      outline: [
        { title: 'Harbor', locator: { schemaVersion: 1, format: 'pdf', pageIndex: 0 }, children: [
          { title: 'Pier', locator: { schemaVersion: 1, format: 'pdf', pageIndex: 1 }, children: [] },
        ] },
        { title: 'Return', locator: { schemaVersion: 1, format: 'pdf', pageIndex: 2 }, children: [] },
      ],
    })
    expect(await inspect(pdfFixture('large'))).toMatchObject({ pageCount: 1000, outline: [] })
    expect(await inspect(pdfFixture('scan'))).toMatchObject({ pageCount: 1, title: 'CongRead scan' })
    expect(await inspect(pdfFixture('text'))).toMatchObject({ title: null, author: null })
    for (const source of ['plain text', pdfFixture('damaged')]) {
      expect(await inspect(source)).toEqual({ code: 'INVALID_CONTENT', message: 'PDF 文件头无效、内容损坏或没有可用页面。' })
    }

    const xmp = [
      '<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>',
      '<x:xmpmeta xmlns:x="adobe:ns:meta/">',
      '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:dc="http://purl.org/dc/elements/1.1/">',
      '<rdf:Description rdf:about="">',
      '<dc:title><rdf:Alt><rdf:li xml:lang="x-default">XMP Harbor</rdf:li></rdf:Alt></dc:title>',
      '<dc:creator><rdf:Seq><rdf:li>Alice</rdf:li><rdf:li>Bob</rdf:li></rdf:Seq></dc:creator>',
      '<dc:description><rdf:Alt><rdf:li xml:lang="x-default">Notes from XMP</rdf:li></rdf:Alt></dc:description>',
      '</rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>',
    ].join('')
    const namedAndXmpPdf = assemblePdf([
      '<< /Type /Catalog /Pages 2 0 R /Metadata 8 0 R /Dests << /chap2 [5 0 R /Fit] >> /Outlines 9 0 R >>',
      '<< /Type /Pages /Count 2 /Kids [3 0 R 5 0 R] >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 180 100] /Resources << /Font << /F1 7 0 R >> >> /Contents 4 0 R >>',
      '<< /Length 31 >>\nstream\nBT /F1 14 Tf 10 50 Td (P1) Tj ET\nendstream',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 180 100] /Resources << /Font << /F1 7 0 R >> >> /Contents 6 0 R >>',
      '<< /Length 31 >>\nstream\nBT /F1 14 Tf 10 50 Td (P2) Tj ET\nendstream',
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
      `<< /Type /Metadata /Subtype /XML /Length ${xmp.length} >>\nstream\n${xmp}\nendstream`,
      '<< /Type /Outlines /First 10 0 R /Last 13 0 R /Count 4 >>',
      '<< /Title (Group) /Parent 9 0 R /Next 13 0 R /First 11 0 R /Last 12 0 R /Count 2 >>',
      '<< /Title (Named Pier) /Parent 10 0 R /Next 12 0 R /Dest (chap2) >>',
      '<< /Title (External) /Parent 10 0 R /Prev 11 0 R /A << /S /URI /URI (https://example.com) >> >>',
      '<< /Title () /Parent 9 0 R /Prev 10 0 R /Dest [3 0 R /Fit] >>',
    ])
    expect(await inspect(namedAndXmpPdf)).toEqual({
      pageCount: 2,
      title: 'XMP Harbor',
      author: 'Alice, Bob',
      description: 'Notes from XMP',
      outlineTruncated: false,
      outline: [
        {
          title: 'Group',
          locator: null,
          children: [
            { title: 'Named Pier', locator: { schemaVersion: 1, format: 'pdf', pageIndex: 1 }, children: [] },
          ],
        },
        { title: '未命名章节', locator: { schemaVersion: 1, format: 'pdf', pageIndex: 0 }, children: [] },
      ],
    })

    const zeros = '00'.repeat(32)
    const encryptObj = `<< /Filter /Standard /V 1 /R 2 /O <${zeros}> /U <${zeros}> /P -4 >>`
    const encryptedBase = assemblePdf([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 180 100] >>',
      encryptObj,
    ])
    const encryptedPdf = encryptedBase.replace(
      '/Size 5 >>',
      '/Size 5 /Encrypt 4 0 R /ID [<00112233445566778899aabbccddeeff> <00112233445566778899aabbccddeeff>] >>',
    )
    expect(await inspect(encryptedPdf)).toEqual({
      code: 'PASSWORD_REQUIRED',
      message: '此 PDF 需要密码，暂不支持打开。',
    })

    await expect.poll(() => page.workers().some(worker => worker.url().includes('pdf.worker'))).toBe(false)
  } finally { await app.close() }
})

test('按需渲染仅加载千页文档可见页附近，缩放取消过期任务且旋转页尺寸准确', async ({}, info) => {
  const app = await launchPdfApp(info)
  try {
    const page = await app.firstWindow()
    const result = await page.evaluate(async ({ largeSource, rotatedSource }) => {
      const url = new URL('./pdf-engine.js', location.href)
      const engine: typeof import('../../src/renderer/features/pdf/engine') = await import(url.href)

      const waitUntil = async (predicate: () => boolean, timeoutMs = 10_000) => {
        const deadline = performance.now() + timeoutMs
        while (!predicate()) {
          if (performance.now() > deadline) throw new Error('等待按需 PDF 渲染超时')
          await new Promise(resolve => setTimeout(resolve, 10))
        }
      }

      const largeSession = engine.openPdf(new TextEncoder().encode(largeSource))
      let largeResult: Record<string, unknown>
      try {
        const doc = await largeSession.ready
        const loadedPages: number[] = []
        const trackedDoc: import('../../src/renderer/features/pdf/renderer').PdfDocumentLike<any> = {
          numPages: doc.numPages,
          getPage(pageNumber: number) {
            loadedPages.push(pageNumber)
            return doc.getPage(pageNumber)
          },
        }
        const controller = new engine.PdfPageRenderController(trackedDoc, {
          scale: 1,
          devicePixelRatio: 1,
          overscan: 1,
          maxConcurrentRenders: 2,
        })
        const canvases = new Map<number, HTMLCanvasElement>()
        const attachWindow = (indices: number[]) => {
          for (const index of indices) {
            let canvas = canvases.get(index)
            if (!canvas) {
              canvas = document.createElement('canvas')
              canvases.set(index, canvas)
            }
            controller.attachCanvas(index, canvas)
          }
        }

        attachWindow([498, 499, 500])
        controller.setWindow([499], 1)
        await waitUntil(() =>
          [498, 499, 500].every(index => controller.getPageState(index).status === 'rendered'),
        )
        const initialLoaded = [...new Set(loadedPages)].sort((a, b) => a - b)

        // 快速连续缩放：触发旧缩放渲染取消并最终收敛至 2.5 倍尺寸（450 x 250）
        controller.setScale(1.5, 1)
        controller.setScale(2.0, 1)
        controller.setScale(2.5, 1)
        await waitUntil(() =>
          [498, 499, 500].every(index =>
            controller.getPageState(index).status === 'rendered' &&
            controller.getPageState(index).scale === 2.5,
          ),
        )
        const zoomedCanvas = canvases.get(499)!
        const zoomedSize = [zoomedCanvas.width, zoomedCanvas.height]
        const cancelledAfterZoom = controller.getStats().cancelledCount

        // 视口跳转至第 100 页附近，清理原 500 页画布并只加载 99/100/101
        attachWindow([98, 99, 100])
        controller.setWindow([99], 1)
        await waitUntil(() =>
          [98, 99, 100].every(index => controller.getPageState(index).status === 'rendered'),
        )
        const clearedOldSize = [canvases.get(499)!.width, canvases.get(499)!.height]
        const totalLoaded = [...new Set(loadedPages)].sort((a, b) => a - b)
        controller.dispose()

        largeResult = { initialLoaded, zoomedSize, cancelledAfterZoom, clearedOldSize, totalLoaded }
      } finally {
        await largeSession.close()
      }

      const rotatedSession = engine.openPdf(new TextEncoder().encode(rotatedSource))
      let rotatedSize: number[]
      try {
        const doc = await rotatedSession.ready
        const controller = new engine.PdfPageRenderController(doc, { scale: 2, devicePixelRatio: 1, overscan: 0 })
        const canvas = document.createElement('canvas')
        controller.attachCanvas(0, canvas)
        controller.setWindow([0], 0)
        await waitUntil(() => controller.getPageState(0).status === 'rendered')
        rotatedSize = [canvas.width, canvas.height]
        controller.dispose()
      } finally {
        await rotatedSession.close()
      }

      return { largeResult, rotatedSize }
    }, { largeSource: pdfFixture('large'), rotatedSource: pdfFixture('rotated') })

    expect(result.largeResult).toEqual({
      initialLoaded: [499, 500, 501],
      zoomedSize: [450, 250],
      cancelledAfterZoom: expect.any(Number),
      clearedOldSize: [0, 0],
      totalLoaded: [99, 100, 101, 499, 500, 501],
    })
    expect((result.largeResult as { cancelledAfterZoom: number }).cancelledAfterZoom).toBeGreaterThanOrEqual(1)
    expect(result.rotatedSize).toEqual([200, 360])
    await expect.poll(() => page.workers().some(worker => worker.url().includes('pdf.worker'))).toBe(false)
  } finally { await app.close() }
})

test('千页样本在有限 LRU 页面缓存下受控淘汰并释放资源，回看被淘汰页仍可准确重绘', async ({}, info) => {
  const app = await launchPdfApp(info)
  try {
    const page = await app.firstWindow()
    const result = await page.evaluate(async largeSource => {
      const url = new URL('./pdf-engine.js', location.href)
      const engine: typeof import('../../src/renderer/features/pdf/engine') = await import(url.href)

      const waitUntil = async (predicate: () => boolean, timeoutMs = 10_000) => {
        const deadline = performance.now() + timeoutMs
        while (!predicate()) {
          if (performance.now() > deadline) throw new Error('等待千页缓存验证超时')
          await new Promise(resolve => setTimeout(resolve, 10))
        }
      }

      const session = engine.openPdf(new TextEncoder().encode(largeSource))
      try {
        const doc = await session.ready
        let realCleanupSucceeded = 0
        const trackedDoc: import('../../src/renderer/features/pdf/renderer').PdfDocumentLike<any> = {
          numPages: doc.numPages,
          cleanup: (keepLoadedFonts?: boolean) => doc.cleanup(keepLoadedFonts),
          async getPage(pageNumber: number) {
            const pdfPage = await doc.getPage(pageNumber)
            const originalCleanup = pdfPage.cleanup.bind(pdfPage)
            pdfPage.cleanup = (resetStats?: boolean) => {
              const ok = originalCleanup(resetStats)
              if (ok) realCleanupSucceeded += 1
              return ok
            }
            return pdfPage
          },
        }

        const maxCachedPages = 6
        const maxCachedBytes = 2 * 1024 * 1024
        const controller = new engine.PdfPageRenderController(trackedDoc, {
          scale: 1,
          devicePixelRatio: 1,
          overscan: 1,
          maxConcurrentRenders: 3,
          maxCachedPages,
          maxCachedBytes,
        })

        const canvases = new Map<number, HTMLCanvasElement>()
        const visit = async (center: number) => {
          const targets = [center - 1, center, center + 1].filter(i => i >= 0 && i < doc.numPages)
          for (const index of targets) {
            let canvas = canvases.get(index)
            if (!canvas) {
              canvas = document.createElement('canvas')
              canvases.set(index, canvas)
            }
            controller.attachCanvas(index, canvas)
          }
          controller.setWindow([center], 1)
          await waitUntil(() => targets.every(index => controller.getPageState(index).status === 'rendered'))
        }

        // 在 1,000 页范围内跨区间翻阅 15 个窗口（覆盖第 1 页至第 1,000 页）
        const checkpoints = [0, 50, 120, 200, 280, 360, 440, 500, 580, 660, 740, 820, 900, 960, 999]
        for (const center of checkpoints) {
          await visit(center)
        }
        const midStats = controller.getCacheStats()

        // 回看最初已被淘汰的第 1 页，确认可无错重新加载并渲染
        await visit(0)
        const revisitedCanvas = canvases.get(0)!
        const revisitedSize = [revisitedCanvas.width, revisitedCanvas.height]
        const revisitedState = controller.getPageState(0).status

        controller.dispose()
        const finalStats = controller.getCacheStats()
        return {
          maxCachedPages,
          maxCachedBytes,
          midStats,
          realCleanupSucceeded,
          revisitedSize,
          revisitedState,
          finalStats,
        }
      } finally {
        await session.close()
      }
    }, pdfFixture('large'))

    expect(result.midStats.pageCount).toBeLessThanOrEqual(result.maxCachedPages)
    expect(result.midStats.peakPageCount).toBeLessThanOrEqual(result.maxCachedPages)
    expect(result.midStats.estimatedBytes).toBeLessThanOrEqual(result.maxCachedBytes)
    expect(result.midStats.peakEstimatedBytes).toBeLessThanOrEqual(result.maxCachedBytes)
    expect(result.midStats.evictions).toBeGreaterThanOrEqual(20)
    expect(result.midStats.cleanupCount).toBeGreaterThanOrEqual(result.midStats.evictions)
    expect(result.realCleanupSucceeded).toBeGreaterThanOrEqual(20)
    expect(result.revisitedState).toBe('rendered')
    expect(result.revisitedSize).toEqual([180, 100])
    expect(result.finalStats.pageCount).toBe(0)
    expect(result.finalStats.estimatedBytes).toBe(0)
    await expect.poll(() => page.workers().some(worker => worker.url().includes('pdf.worker'))).toBe(false)
  } finally { await app.close() }
})

test('PDF 适合宽度、自定义缩放与连续/单页跳页在真实引擎中尺寸和当前页准确', async ({}, info) => {
  const app = await launchPdfApp(info)
  try {
    const page = await app.firstWindow()
    const result = await page.evaluate(async ({ largeSource, rotatedSource }) => {
      const url = new URL('./pdf-engine.js', location.href)
      const engine: typeof import('../../src/renderer/features/pdf/engine') = await import(url.href)

      const waitUntil = async (predicate: () => boolean, timeoutMs = 10_000) => {
        const deadline = performance.now() + timeoutMs
        while (!predicate()) {
          if (performance.now() > deadline) throw new Error('等待视图控制渲染超时')
          await new Promise(resolve => setTimeout(resolve, 10))
        }
      }

      const largeSession = engine.openPdf(new TextEncoder().encode(largeSource))
      let largeOutcome: Record<string, unknown>
      try {
        const doc = await largeSession.ready
        const firstPage = await doc.getPage(1)
        const baseViewport = firstPage.getViewport({ scale: 1 })
        const fitScale = engine.computeFitWidthScale(392, baseViewport.width, 32)
        const customScale = engine.stepPdfZoom(fitScale, 'in')
        const layout = engine.computeContinuousPageLayout(
          doc.numPages,
          fitScale,
          new Map([[0, { width: baseViewport.width, height: baseViewport.height }]]),
          { width: baseViewport.width, height: baseViewport.height },
        )
        const targetIndex = engine.parsePdfPageInput('500', doc.numPages)!
        const targetTop = engine.getContinuousPageTop(layout, targetIndex)
        const visibleAfterJump = engine.findVisibleContinuousPages(layout, targetTop, 420)

        const controller = new engine.PdfPageRenderController(doc, {
          scale: fitScale,
          devicePixelRatio: 1,
          overscan: 0,
        })
        const canvas = document.createElement('canvas')
        controller.attachCanvas(targetIndex, canvas)
        controller.setWindow([visibleAfterJump.currentPageIndex], 0)
        await waitUntil(() => controller.getPageState(targetIndex).status === 'rendered')
        const fitCanvasSize = [canvas.width, canvas.height]

        controller.setScale(customScale, 1)
        await waitUntil(() =>
          controller.getPageState(targetIndex).status === 'rendered' &&
          controller.getPageState(targetIndex).scale === customScale,
        )
        const customCanvasSize = [canvas.width, canvas.height]
        controller.dispose()

        largeOutcome = {
          fitScale,
          customScale,
          targetIndex,
          currentPageAfterJump: visibleAfterJump.currentPageIndex,
          fitCanvasSize,
          customCanvasSize,
        }
      } finally {
        await largeSession.close()
      }

      const rotatedSession = engine.openPdf(new TextEncoder().encode(rotatedSource))
      let rotatedOutcome: Record<string, unknown>
      try {
        const doc = await rotatedSession.ready
        const firstPage = await doc.getPage(1)
        const baseViewport = firstPage.getViewport({ scale: 1 })
        const fitScale = engine.computeFitWidthScale(392, baseViewport.width, 32)
        const controller = new engine.PdfPageRenderController(doc, {
          scale: fitScale,
          devicePixelRatio: 1,
          overscan: 0,
        })
        const canvas = document.createElement('canvas')
        controller.attachCanvas(0, canvas)
        controller.setWindow([0], 0)
        await waitUntil(() => controller.getPageState(0).status === 'rendered')
        rotatedOutcome = { fitScale, canvasSize: [canvas.width, canvas.height] }
        controller.dispose()
      } finally {
        await rotatedSession.close()
      }

      return { largeOutcome, rotatedOutcome }
    }, { largeSource: pdfFixture('large'), rotatedSource: pdfFixture('rotated') })

    expect(result.largeOutcome).toEqual({
      fitScale: 2,
      customScale: 2.5,
      targetIndex: 499,
      currentPageAfterJump: 499,
      fitCanvasSize: [360, 200],
      customCanvasSize: [450, 250],
    })
    expect(result.rotatedOutcome).toEqual({
      fitScale: 3.6,
      canvasSize: [360, 648],
    })
    await expect.poll(() => page.workers().some(worker => worker.url().includes('pdf.worker'))).toBe(false)
  } finally { await app.close() }
})

test('PDF 文字层支持真实选区复制与逐页索引，扫描型样本标记无文字层且不提供 OCR', async ({}, info) => {
  const app = await launchPdfApp(info)
  try {
    const page = await app.firstWindow()
    const result = await page.evaluate(async ({ textSource, scanSource, embeddedSource, rotatedSource, outlineSource }) => {
      const url = new URL('./pdf-engine.js', location.href)
      const engine: typeof import('../../src/renderer/features/pdf/engine') = await import(url.href)

      const runIndex = async (source: string) => {
        const session = engine.openPdf(new TextEncoder().encode(source))
        try {
          const doc = await session.ready
          return await engine.indexPdfDocumentText(doc)
        } finally {
          await session.close()
        }
      }

      const textIndex = await runIndex(textSource)
      const scanIndex = await runIndex(scanSource)
      const embeddedIndex = await runIndex(embeddedSource)
      const outlineIndex = await runIndex(outlineSource)

      // 真实旋转页文字层坐标投影验证
      const rotatedSession = engine.openPdf(new TextEncoder().encode(rotatedSource))
      let rotatedRun: Record<string, unknown> | null = null
      try {
        const doc = await rotatedSession.ready
        const first = await doc.getPage(1)
        const extracted = await engine.extractPdfPageText(first, 0, 1)
        const run = extracted.runs[0] ?? null
        rotatedRun = run ? {
          text: run.text,
          angleDeg: run.angleDeg,
          normX: run.normX,
          normY: run.normY,
        } : null
      } finally {
        await rotatedSession.close()
      }

      // 真实 Chromium DOM 文字层挂载与选区读取/复制验证
      const textSession = engine.openPdf(new TextEncoder().encode(textSource))
      let selectionOutcome: Record<string, unknown>
      try {
        const doc = await textSession.ready
        const first = await doc.getPage(1)
        const extracted = await engine.extractPdfPageText(first, 0, 2)
        const host = document.createElement('div')
        host.style.cssText = 'position:relative;width:360px;height:200px;'
        const layer = document.createElement('div')
        layer.setAttribute('data-pdf-text-page', '0')
        layer.style.cssText = 'position:absolute;inset:0;'
        for (const run of extracted.runs) {
          const span = document.createElement('span')
          span.setAttribute('data-pdf-run-index', String(run.index))
          span.setAttribute('data-norm-x', String(run.normX))
          span.setAttribute('data-norm-y', String(run.normY))
          span.setAttribute('data-norm-w', String(run.normWidth))
          span.setAttribute('data-norm-h', String(run.normHeight))
          span.style.cssText = `position:absolute;left:${run.left}px;top:${run.top}px;font-size:${run.fontSize}px;`
          span.textContent = run.text
          layer.appendChild(span)
        }
        host.appendChild(layer)
        document.body.appendChild(host)
        try {
          const firstSpan = layer.querySelector('span')!
          const range = document.createRange()
          range.selectNodeContents(firstSpan)
          const selection = window.getSelection()!
          selection.removeAllRanges()
          selection.addRange(range)
          const snapshot = engine.readPdfTextSelection(selection, host)
          let copied = ''
          const onCopy = (event: ClipboardEvent) => {
            copied = window.getSelection()?.toString() ?? ''
            event.preventDefault()
          }
          document.addEventListener('copy', onCopy)
          try {
            document.execCommand('copy')
          } finally {
            document.removeEventListener('copy', onCopy)
          }
          selection.removeAllRanges()
          selectionOutcome = { snapshot, copied }
        } finally {
          host.remove()
        }
      } finally {
        await textSession.close()
      }

      return { textIndex, scanIndex, embeddedIndex, outlineIndex, rotatedRun, selectionOutcome }
    }, {
      textSource: pdfFixture('text'),
      scanSource: pdfFixture('scan'),
      embeddedSource: pdfFixture('embedded'),
      rotatedSource: pdfFixture('rotated'),
      outlineSource: pdfFixture('outline'),
    })

    expect(result.textIndex).toMatchObject({
      pageCount: 1,
      textPageCount: 1,
      isScanned: false,
      ocrSupported: false,
      pages: [{ pageIndex: 0, text: 'CongRead PDF', hasText: true, locator: { schemaVersion: 1, format: 'pdf', pageIndex: 0 } }],
    })
    expect(result.scanIndex).toEqual({
      pageCount: 1,
      textPageCount: 0,
      totalCharacters: 0,
      isScanned: true,
      ocrSupported: false,
      pages: [{ pageIndex: 0, text: '', hasText: false, locator: { schemaVersion: 1, format: 'pdf', pageIndex: 0 } }],
    })
    expect(result.embeddedIndex).toMatchObject({
      isScanned: false,
      ocrSupported: false,
      pages: [{ pageIndex: 0, text: 'C', hasText: true }],
    })
    expect(result.outlineIndex.pages.map(p => [p.pageIndex, p.text])).toEqual([
      [0, 'Page 1'],
      [1, 'Page 2'],
      [2, 'Page 3'],
    ])
    expect(result.rotatedRun).toMatchObject({ text: 'Page 1', angleDeg: 90 })
    expect((result.rotatedRun as { normX: number }).normX).toBeGreaterThanOrEqual(0)
    expect((result.rotatedRun as { normX: number }).normX).toBeLessThanOrEqual(1)
    expect(result.selectionOutcome).toMatchObject({
      copied: 'CongRead PDF',
      snapshot: { pageIndex: 0, text: 'CongRead PDF', startRunIndex: 0, endRunIndex: 0 },
    })
    await expect.poll(() => page.workers().some(worker => worker.url().includes('pdf.worker'))).toBe(false)
  } finally { await app.close() }
})
