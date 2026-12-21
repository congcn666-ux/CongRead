import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const css = readFileSync(path.resolve('src/renderer/styles/app.css'), 'utf8')

const TOKEN_NAMES = [
  'canvas', 'paper', 'surface', 'surface-subtle', 'text', 'reading-text', 'muted', 'accent', 'on-accent',
  'accent-hover', 'accent-soft', 'hover', 'active', 'border', 'divider', 'control-border', 'track',
  'scrollbar', 'error', 'error-surface', 'error-border', 'focus', 'selection-text',
  'selection-surface', 'match-text', 'match-surface', 'current-match-text',
  'current-match-surface', 'shadow', 'cover-spine', 'cover-text', 'cover-rust',
  'cover-sage', 'cover-slate', 'cover-ochre',
] as const

type ThemeName = 'light' | 'sepia' | 'dark'
type TokenName = typeof TOKEN_NAMES[number]
type Palette = Record<TokenName, string>

function hexRgb(value: string): [number, number, number] {
  expect(value).toMatch(/^#[0-9a-fA-F]{6}$/)
  return [0, 2, 4].map((index) => parseInt(value.slice(index + 1, index + 3), 16)) as [number, number, number]
}

function contrastRatio(foreground: string, background: string): number {
  const luminance = (color: string) => {
    const [r, g, b] = hexRgb(color).map((component) => {
      const channel = component / 255
      return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
    })
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  const first = luminance(foreground), second = luminance(background)
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05)
}

function readTokens(block: string, theme: ThemeName): Partial<Palette> {
  const tokens: Partial<Palette> = {}
  for (const match of block.matchAll(/--color-([a-z-]+):\s*([^;]+);/g)) {
    const name = match[1] as TokenName
    const value = match[2]!.trim()
    const lightDark = value.match(/^light-dark\((#[0-9a-fA-F]{6}),\s*(#[0-9a-fA-F]{6})\)$/)
    tokens[name] = lightDark ? (theme === 'dark' ? lightDark[2]! : lightDark[1]!) : value
  }
  return tokens
}

function palettes(): Record<ThemeName, Palette> {
  const root = css.match(/:root \{[\s\S]*?\n\}/)?.[0]
  const sepia = css.match(/:root\[data-theme="sepia"\] \{[\s\S]*?\n\}/)?.[0]
  expect(root).toBeTruthy()
  expect(sepia).toBeTruthy()
  const light = readTokens(root!, 'light')
  const dark = readTokens(root!, 'dark')
  return {
    light: light as Palette,
    dark: dark as Palette,
    sepia: { ...light, ...readTokens(sepia!, 'sepia') } as Palette,
  }
}

const TEXT_PAIRS: ReadonlyArray<readonly [TokenName, TokenName]> = [
  ['text', 'canvas'], ['text', 'paper'], ['text', 'surface'],
  ['reading-text', 'paper'],
  ['muted', 'canvas'], ['muted', 'paper'], ['muted', 'surface'], ['muted', 'surface-subtle'],
  ['accent', 'canvas'], ['accent', 'surface'], ['accent', 'accent-soft'], ['on-accent', 'accent'],
  ['error', 'canvas'], ['error', 'surface'], ['error', 'error-surface'],
  ['match-text', 'match-surface'], ['current-match-text', 'current-match-surface'],
  ['selection-text', 'selection-surface'],
  ['cover-text', 'cover-rust'], ['cover-text', 'cover-sage'], ['cover-text', 'cover-slate'],
]

const UI_PAIRS: ReadonlyArray<readonly [TokenName, TokenName]> = [
  ['focus', 'canvas'], ['focus', 'paper'], ['focus', 'surface'],
  ['control-border', 'surface'],
  ['cover-text', 'cover-ochre'],
]

describe('Q11-01 主题语义色与对比度', () => {
  const themes = palettes()

  it('浅色、护眼、深色各自提取完整语义色，且三套画布互不相同', () => {
    for (const theme of ['light', 'sepia', 'dark'] as const) {
      expect(Object.keys(themes[theme]).sort()).toEqual([...TOKEN_NAMES].sort())
      for (const name of TOKEN_NAMES) hexRgb(themes[theme][name])
    }
    expect(new Set([themes.light.canvas, themes.sepia.canvas, themes.dark.canvas]).size).toBe(3)
    expect(css).toMatch(/:root\[data-theme="dark"\] \{ color-scheme: dark; \}/)
    expect(css).toMatch(/:root\[data-theme="sepia"\]/)
  })

  it.each(['light', 'sepia', 'dark'] as const)('%s 正文与控件文字对比度达到 4.5:1，焦点和控件边框达到 3:1', (theme) => {
    const palette = themes[theme]
    for (const [foreground, background] of TEXT_PAIRS) {
      expect(contrastRatio(palette[foreground], palette[background]), `${theme} ${foreground} on ${background}`)
        .toBeGreaterThanOrEqual(4.5)
    }
    for (const [foreground, background] of UI_PAIRS) {
      expect(contrastRatio(palette[foreground], palette[background]), `${theme} ${foreground} on ${background}`)
        .toBeGreaterThanOrEqual(3)
    }
  })
})
