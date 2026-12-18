import { _electron as electron, expect, test, type TestInfo } from '@playwright/test'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { minimalPdf } from '../fixtures/pdf/minimal'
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
          return { error: (error as Error).name }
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
        case 'damaged': expect(result).toEqual({ error: 'InvalidPDFException' }); break
        case 'script': expect(result).toMatchObject({ scripts: ['globalThis.congReadPdfMarker = 1;'], executed: false }); break
      }
    })
    await expect.poll(() => page.workers().some(worker => worker.url().includes('pdf.worker'))).toBe(false)
  } finally { await app.close() }
})
