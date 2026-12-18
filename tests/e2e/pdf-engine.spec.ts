import { _electron as electron, expect, test } from '@playwright/test'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { minimalPdf } from '../fixtures/pdf/minimal'

test('PDF.js 在独立本地 worker 解析文字并渲染画布，关闭后释放线程', async ({}, info) => {
  const root = path.resolve(__dirname, '../..')
  const packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
  const app = await electron.launch({
    executablePath: packaged ? path.join(root, 'out', 'CongRead-win32-x64', 'CongRead.exe') : require('electron') as string,
    args: packaged ? [] : [root],
    env: { ...process.env, CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: info.outputPath('profile') },
  })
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
