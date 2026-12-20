import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const rendererRoot = path.resolve('src/renderer')
const appCss = readFileSync(path.join(rendererRoot, 'styles/app.css'), 'utf8')

const FONT_TOKENS = {
  '2xs': '11px',
  xs: '12px',
  sm: '13px',
  md: '14px',
  lg: '15px',
  xl: '16px',
  '2xl': '18px',
  icon: '22px',
  cover: '27px',
  reading: '20px',
  display: 'clamp(42px, 5vw, 64px)',
  page: 'clamp(26px, 3vw, 36px)',
  stat: 'clamp(18px, 2.5vw, 30px)',
  drop: 'clamp(18px, 3vw, 28px)',
} as const

const LEADING_TOKENS = {
  none: '1',
  tight: '1.3',
  heading: '1.35',
  ui: '1.4',
  snug: '1.5',
  body: '1.6',
  relaxed: '1.7',
  reading: '1.8',
} as const

const SPACE_STEPS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 16, 18, 20, 22, 24, 26, 28, 30, 32, 36, 38, 40, 48, 54, 56, 68, 84, 96] as const

const FOCUS_TOKENS = {
  width: '3px',
  offset: '3px',
  'offset-inset': '-3px',
} as const

function cssFiles(dir: string): string[] {
  const files: string[] = []
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name)
    if (statSync(full).isDirectory()) {
      if (name === '.vite') continue
      files.push(...cssFiles(full))
    } else if (name.endsWith('.css')) files.push(full)
  }
  return files
}

function declarations(css: string, property: string): string[] {
  return [...css.matchAll(new RegExp(`${property}:\\s*([^;]+);`, 'g'))].map((match) => match[1]!.trim())
}

function rootBlock(): string {
  const block = appCss.match(/:root \{[\s\S]*?\n\}/)?.[0]
  expect(block).toBeTruthy()
  return block!
}

function tokenValue(block: string, name: string): string | undefined {
  return block.match(new RegExp(`${name}:\\s*([^;]+);`))?.[1]?.trim()
}

const FONT_SIZE_OK = /^(?:var\(--font-size-[a-z0-9-]+\)|var\(--reader-font-size\)|var\(--epub-font-size(?:,\s*var\(--font-size-reading\))?\)|0\.85em)$/
const LINE_HEIGHT_OK = /^(?:var\(--leading-[a-z]+\)|var\(--reader-line-height\)|var\(--epub-line-height(?:,\s*var\(--leading-reading\))?\))$/
const SPACE_ATOM_OK = /^(?:0|auto|inherit|normal|var\(--space-\d+\)|var\(--reader-paragraph-spacing\)|calc\(-1 \* var\(--space-\d+\)\)|-?[\d.]+(?:%|vh|vw|em|rem))$/

function spaceExprOk(value: string): boolean {
  if (/\d+px/.test(value)) return false
  const stripped = value
    .replace(/clamp\((?:[^()]|\([^()]*\))*\)/g, 'CLAMP')
    .replace(/calc\((?:[^()]|\([^()]*\))*\)/g, 'CALC')
  return stripped.split(/\s+/).every((part) => SPACE_ATOM_OK.test(part) || part === 'CLAMP' || part === 'CALC')
}

describe('Q11-02 字号、行距、间距与焦点变量', () => {
  const files = cssFiles(rendererRoot)
  const sources = files.map((file) => ({ file: path.relative(process.cwd(), file).replaceAll('\\', '/'), css: readFileSync(file, 'utf8') }))

  it('在 :root 提取完整字号、行距、间距和焦点变量', () => {
    const root = rootBlock()
    for (const [name, value] of Object.entries(FONT_TOKENS)) {
      expect(tokenValue(root, `--font-size-${name}`), `--font-size-${name}`).toBe(value)
    }
    for (const [name, value] of Object.entries(LEADING_TOKENS)) {
      expect(tokenValue(root, `--leading-${name}`), `--leading-${name}`).toBe(value)
    }
    for (const step of SPACE_STEPS) {
      expect(tokenValue(root, `--space-${step}`), `--space-${step}`).toBe(`${step}px`)
    }
    for (const [name, value] of Object.entries(FOCUS_TOKENS)) {
      expect(tokenValue(root, `--focus-${name}`), `--focus-${name}`).toBe(value)
    }
  })

  it('界面字号和行距只引用变量，阅读正文继续走用户排版变量', () => {
    for (const { file, css } of sources) {
      for (const value of declarations(css, 'font-size')) {
        expect(value, `${file} font-size ${value}`).toMatch(FONT_SIZE_OK)
      }
      for (const value of declarations(css, 'line-height')) {
        expect(value, `${file} line-height ${value}`).toMatch(LINE_HEIGHT_OK)
      }
      for (const match of css.matchAll(/(?:^|[^-])font:\s*([^;]+);/gm)) {
        const value = match[1]!.trim()
        if (value === 'inherit') continue
        expect(value, `${file} font ${value}`).toMatch(/var\(--font-size-page\)\/var\(--leading-tight\)/)
      }
    }
    expect(appCss).toMatch(/\.reader-content \{[\s\S]*font-size: var\(--reader-font-size\);/)
    expect(appCss).toMatch(/\.reader-content \{[\s\S]*line-height: var\(--reader-line-height\);/)
  })

  it('内边距、外边距和间隙只使用间距变量或零值', () => {
    const properties = ['padding', 'padding-inline', 'padding-block', 'padding-block-end', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
      'margin', 'margin-inline', 'margin-block', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
      'gap', 'row-gap', 'column-gap', 'scroll-padding']
    for (const { file, css } of sources) {
      for (const property of properties) {
        for (const value of declarations(css, property)) {
          expect(spaceExprOk(value), `${file} ${property}: ${value}`).toBe(true)
        }
      }
    }
  })

  it('键盘焦点统一为 3px 焦点环，内嵌控件使用内缩偏移', () => {
    const root = rootBlock()
    expect(tokenValue(root, '--focus-width')).toBe('3px')
    expect(appCss).toMatch(/:is\(button, input, select, textarea, a\):focus-visible \{\s*outline: var\(--focus-width\) solid var\(--color-focus\);\s*outline-offset: var\(--focus-offset\);/)
    for (const { file, css } of sources) {
      for (const match of css.matchAll(/:focus-visible[^{]*\{([^}]*)\}/g)) {
        const body = match[1]!
        const outline = body.match(/outline:\s*([^;]+);/)?.[1]?.trim()
        if (outline) {
          expect(outline, `${file} ${outline}`).toBe('var(--focus-width) solid var(--color-focus)')
        }
        const offset = body.match(/outline-offset:\s*([^;]+);/)?.[1]?.trim()
        if (offset) {
          expect(['var(--focus-offset)', 'var(--focus-offset-inset)'], `${file} ${offset}`).toContain(offset)
        }
      }
      expect(css, file).not.toMatch(/outline:\s*2px solid/)
      expect(css, file).not.toMatch(/#2467be/)
    }
  })
})
