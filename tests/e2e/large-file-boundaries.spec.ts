import { _electron as electron, expect, test } from '@playwright/test'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { MAX_BOOK_BYTES } from '../../src/shared/models'
import { epubEntries } from '../fixtures/epub'
import { fixtureZip } from '../fixtures/epub/zip'
import { minimalPdf } from '../fixtures/pdf/minimal'
import { resolveE2eLaunch } from './executable'

type Format = 'txt' | 'epub' | 'pdf'
function sample(format: Format, size: number) {
  if (format === 'txt') {
    const block = 'Sea wind and rain. '.repeat(100) + '\n'
    return Buffer.alloc(size, block)
  }
  if (format === 'epub') {
    const resource = 'OPS/extra.dat'
    const build = (length: number) => fixtureZip([...epubEntries(), [resource, Buffer.alloc(length)]], [resource])
    return build(size - build(0).length)
  }
  // Insert whitespace before the xref table, preserving all object offsets.
  const pdf = minimalPdf()
  const index = pdf.indexOf('xref\n')
  const tail = pdf.slice(index).replace(/startxref\n\d+/, 'startxref\n00000000')
  const offset = size - tail.length
  return Buffer.from(pdf.slice(0, index) + ' '.repeat(offset - index)
    + tail.replace('startxref\n00000000', 'startxref\n' + offset))
}

for (const format of ['txt', 'epub', 'pdf'] as const) {
  for (const delta of [-1, 0, 1]) {
    test(`${format} 文件上限偏移 ${delta} 字节`, async ({}, info) => {
      const dir = await mkdtemp(path.join(tmpdir(), 'congread-limit-'))
      const profile = path.join(dir, 'profile')
      const source = path.join(dir, '边界样书.' + format)
      const data = sample(format, MAX_BOOK_BYTES + delta)
      expect(data.length).toBe(MAX_BOOK_BYTES + delta)
      await writeFile(source, data)
      const target = resolveE2eLaunch()
      const app = await electron.launch({
        executablePath: target.executablePath, args: [...target.args],
        env: { ...process.env, CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: profile, CONGREAD_E2E_IMPORT_PATH: source },
      })
      try {
        const page = await app.firstWindow()
        const choose = page.getByRole('button', { name: '选择电子书' })
        await choose.waitFor()
        if (delta === 1) await page.screenshot({ path: info.outputPath('before.png') })
        const sampler = await app.evaluateHandle(({ app }) => {
          const current = () => app.getAppMetrics().reduce((n, p) => n + p.memory.workingSetSize, 0)
          const initial = current()
          let peak = initial
          const timer = setInterval(() => { peak = Math.max(peak, current()) }, 25)
          return () => {
            clearInterval(timer)
            return { initial, peak: Math.max(peak, current()) }
          }
        })
        const start = performance.now()
        await choose.press('Enter')
        let opened = 0
        if (delta > 0) {
          await page.getByText('单本文件不能超过 20 MiB（20,971,520 字节）。').first().waitFor()
        } else {
          const open = page.getByRole('button', { name: /^打开《/ })
          await open.waitFor()
          opened = performance.now()
          await open.press('Enter')
          if (format === 'pdf') await page.locator('[data-render-status="rendered"]').first().waitFor()
          else await page.getByTestId('reader-scroll').getByText(format === 'epub' ? '潮水在石阶上写了一行字。' : /Sea wind/).first().waitFor()
        }
        const end = performance.now()
        const memory = await sampler.evaluate(finish => finish())
        expect(memory.initial).toBeGreaterThan(0)
        console.log(JSON.stringify({ format, delta, importMs: Math.round((opened || end) - start),
          openMs: opened ? Math.round(end - opened) : null, ...memory }))
        const books = await page.evaluate(() => window.congRead.listBooks())
        if (!books.ok) throw new Error('书架读取失败')
        expect(books.value).toHaveLength(delta > 0 ? 0 : 1)
        const folders = await readdir(path.join(profile, 'books')).catch(error => {
          if (error.code === 'ENOENT') return []
          throw error
        })
        expect(folders).toEqual(books.value.map(book => book.id))
        expect((await readFile(source)).equals(data)).toBe(true)
        if (delta >= 0) await page.screenshot({ path: info.outputPath('after.png') })
      } finally {
        await app.close()
        await rm(dir, { recursive: true, force: true, maxRetries: 3 })
      }
    })
  }
}
