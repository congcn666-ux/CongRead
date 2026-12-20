import { _electron as electron, expect, test, type Page } from '@playwright/test'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

const root = path.resolve(__dirname, '../..')
const packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string
const labels = { light: '浅色', sepia: '护眼', dark: '深色' } as const

function parseColor(value: string): { rgb: number[]; alpha: number } {
  const srgb = value.match(/^color\(srgb ([\d.]+) ([\d.]+) ([\d.]+)(?: \/ ([\d.]+))?\)$/)
  if (srgb) return { rgb: srgb.slice(1, 4).map((channel) => Math.round(Number(channel) * 255)), alpha: srgb[4] ? Number(srgb[4]) : 1 }
  expect(value).toMatch(/^rgba?\(\d+, \d+, \d+(?:, [\d.]+)?\)$/)
  const parts = value.match(/[\d.]+/g)!.map(Number)
  return { rgb: parts.slice(0, 3), alpha: parts[3] ?? 1 }
}

function composite(foreground: string, background: string): string {
  const top = parseColor(foreground), bottom = parseColor(background)
  const rgb = top.rgb.map((channel, index) => Math.round(channel * top.alpha + bottom.rgb[index]! * (1 - top.alpha)))
  return `rgb(${rgb.join(', ')})`
}

function contrastRatio(foreground: string, background: string): number {
  const luminance = (color: string) => {
    const [r, g, b] = parseColor(color).rgb.map((component) => {
      const channel = component / 255
      return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
    })
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  const first = luminance(foreground), second = luminance(background)
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05)
}

async function sampleReader(page: Page) {
  return page.evaluate(() => {
    const toolbar = document.querySelector('.reader-toolbar') as HTMLElement
    const title = toolbar.querySelector('h1') as HTMLElement
    const body = document.querySelector('.reader-content') as HTMLElement
    const paragraph = document.querySelector('.text-block') as HTMLElement
    const search = document.querySelector('.search-trigger') as HTMLElement
    const paper = getComputedStyle(document.querySelector('.reader-page')!).backgroundColor
    const toolbarBox = toolbar.getBoundingClientRect()
    const buttons = [...toolbar.querySelectorAll('button')].map((button) => {
      const box = button.getBoundingClientRect()
      return { text: button.textContent?.trim() || button.getAttribute('aria-label'), left: box.left, right: box.right, top: box.top, bottom: box.bottom }
    })
    return {
      paper,
      toolbar: { color: getComputedStyle(title).color, background: getComputedStyle(toolbar).backgroundColor, fontSize: getComputedStyle(title).fontSize, height: Math.round(toolbarBox.height) },
      body: { color: getComputedStyle(paragraph).color, background: paper, fontSize: getComputedStyle(body).fontSize, lineHeight: getComputedStyle(body).lineHeight },
      search: { color: getComputedStyle(search).color, background: getComputedStyle(toolbar).backgroundColor, fontSize: getComputedStyle(search).fontSize },
      buttons,
      viewport: window.innerWidth,
    }
  })
}

test('Q11-04 同一主题下正文与工具栏样张保持字号、对比度和窄窗可见', async ({}, info) => {
  test.setTimeout(90_000)
  const data = info.outputPath('data')
  const source = info.outputPath('山海旧录.txt')
  const shots = path.join(root, 'out', 'q11-04')
  await mkdir(data, { recursive: true })
  await mkdir(shots, { recursive: true })
  await writeFile(source, '第一章 起航\n\n青松翠竹间有清风徐来，山泉叮咚作响。\n\n船队穿越星河灯塔，驶向辽阔海面。\n', 'utf8')
  const app = await electron.launch({
    executablePath,
    args: ['--force-color-profile=srgb', ...(packaged ? [] : [root])],
    env: { ...process.env, CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: data, CONGREAD_E2E_IMPORT_PATH: source },
  })
  try {
    const page = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1180, 800))
    await page.getByRole('button', { name: '选择电子书' }).click()
    await page.getByRole('button', { name: '打开《山海旧录》' }).click()
    await expect(page.getByRole('heading', { name: '山海旧录' })).toBeVisible({ timeout: 15_000 })
    await expect(page.locator('.text-block').first()).toBeVisible()

    const evidence = []
    for (const theme of ['light', 'sepia', 'dark'] as const) {
      await page.getByRole('button', { name: '主题' }).click()
      await page.getByRole('radio', { name: labels[theme] }).press('Space')
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
      await page.getByRole('button', { name: '关闭', exact: true }).click()
      for (const width of [1180, 760] as const) {
        await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setSize(size, 800), width)
        await expect.poll(() => page.evaluate(() => window.innerWidth)).toBeGreaterThan(width - 40)
        const sample = await sampleReader(page)
        expect(sample.toolbar.fontSize).toBe('14px')
        expect(sample.body.fontSize).toBe('20px')
        const toolbarBg = composite(sample.toolbar.background, sample.paper)
        const ratios = {
          title: contrastRatio(sample.toolbar.color, toolbarBg),
          body: contrastRatio(sample.body.color, sample.paper),
          search: contrastRatio(sample.search.color, toolbarBg),
        }
        expect(ratios.title, `${theme} ${width} title`).toBeGreaterThanOrEqual(4.5)
        expect(ratios.body, `${theme} ${width} body`).toBeGreaterThanOrEqual(4.5)
        expect(ratios.search, `${theme} ${width} search`).toBeGreaterThanOrEqual(4.5)
        for (const button of sample.buttons) {
          expect(button.left, `${theme} ${width} ${button.text}`).toBeGreaterThanOrEqual(-1)
          expect(button.right, `${theme} ${width} ${button.text}`).toBeLessThanOrEqual(sample.viewport + 1)
        }
        const shot = `reader-${theme}-${width}.png`
        await page.screenshot({ path: path.join(shots, shot) })
        evidence.push({ theme, width, sample, ratios: Object.fromEntries(Object.entries(ratios).map(([key, value]) => [key, Number(value.toFixed(2))])), shot })
      }
    }
    await writeFile(path.join(shots, 'reader-sample.json'), JSON.stringify(evidence, null, 2))
  } finally {
    await app.close()
  }
})
