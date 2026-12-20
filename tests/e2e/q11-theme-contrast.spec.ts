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

async function sample(page: Page) {
  return page.evaluate(() => {
    const pick = (selector: string) => {
      const node = document.querySelector(selector)
      if (!node) throw new Error(`missing ${selector}`)
      const style = getComputedStyle(node)
      return { color: style.color, background: style.backgroundColor }
    }
    const canvas = getComputedStyle(document.documentElement).backgroundColor
    const title = pick('.library-header h1')
    const subtitle = pick('.subtitle')
    const primary = pick('.primary-button')
    const card = document.querySelector('.book-card')
    if (!card) throw new Error('missing .book-card')
    const mutedNode = document.querySelector('.book-details p')
    if (!mutedNode) throw new Error('missing .book-details p')
    const muted = { color: getComputedStyle(mutedNode).color, background: getComputedStyle(card).backgroundColor }
    const cover = pick('.book-cover')
    return { canvas, title, subtitle, primary, muted, cover }
  })
}

test('Q11-01 真实 Electron 提取三主题语义色并核对书架对比度', async ({}, info) => {
  test.setTimeout(60_000)
  const data = info.outputPath('data')
  const source = info.outputPath('山海旧录.txt')
  const shots = path.join(root, 'out', 'q11-01')
  await mkdir(data, { recursive: true })
  await mkdir(shots, { recursive: true })
  await writeFile(source, '第一章 起航\n\n青松翠竹间有清风徐来。\n', 'utf8')
  const app = await electron.launch({
    executablePath,
    args: ['--force-color-profile=srgb', ...(packaged ? [] : [root])],
    env: { ...process.env, CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: data, CONGREAD_E2E_IMPORT_PATH: source },
  })
  try {
    const page = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1180, 800))
    await page.getByRole('button', { name: '选择电子书' }).click()
    await expect(page.getByRole('button', { name: '打开《山海旧录》' })).toBeVisible({ timeout: 15_000 })
    const evidence = []
    for (const theme of ['light', 'sepia', 'dark'] as const) {
      await page.getByRole('button', { name: '主题' }).click()
      await page.getByRole('radio', { name: labels[theme] }).press('Space')
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
      await page.getByRole('button', { name: '关闭', exact: true }).click()
      const colors = await sample(page)
      const pairs = {
        title: { foreground: colors.title.color, background: colors.canvas, minimum: 4.5 },
        subtitle: { foreground: colors.subtitle.color, background: colors.canvas, minimum: 4.5 },
        muted: { foreground: colors.muted.color, background: composite(colors.muted.background, colors.canvas), minimum: 4.5 },
        primary: { foreground: colors.primary.color, background: colors.primary.background, minimum: 4.5 },
        cover: { foreground: colors.cover.color, background: colors.cover.background, minimum: 3 },
      }
      for (const [role, pair] of Object.entries(pairs)) {
        expect(contrastRatio(pair.foreground, pair.background), `${theme} ${role}`).toBeGreaterThanOrEqual(pair.minimum)
      }
      await page.screenshot({ path: path.join(shots, `shelf-${theme}-1180.png`) })
      evidence.push({ theme, colors, pairs: Object.fromEntries(Object.entries(pairs).map(([role, pair]) => [role, {
        ...pair, ratio: Number(contrastRatio(pair.foreground, pair.background).toFixed(2)),
      }])) })
    }
    await writeFile(path.join(shots, 'theme-contrast.json'), JSON.stringify(evidence, null, 2))
    expect(new Set(evidence.map((item) => item.colors.canvas)).size).toBe(3)
  } finally {
    await app.close()
  }
})
