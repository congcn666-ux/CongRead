import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const rendererRoot = path.resolve('src/renderer')
const appCss = readFileSync(path.join(rendererRoot, 'styles/app.css'), 'utf8')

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

function rootBlock(): string {
  const block = appCss.match(/:root \{[\s\S]*?\n\}/)?.[0]
  expect(block).toBeTruthy()
  return block!
}

function tokenValue(block: string, name: string): string | undefined {
  return block.match(new RegExp(`${name}:\\s*([^;]+);`))?.[1]?.trim()
}

describe('Q11-05 按钮、菜单与弹窗交互状态', () => {
  const sources = cssFiles(rendererRoot).map((file) => ({
    file: path.relative(process.cwd(), file).replaceAll('\\', '/'),
    css: readFileSync(file, 'utf8'),
  }))

  it('提取禁用透明度与光标变量', () => {
    const root = rootBlock()
    expect(tokenValue(root, '--opacity-disabled')).toBe('0.55')
    expect(tokenValue(root, '--cursor-disabled')).toBe('default')
    expect(tokenValue(root, '--cursor-busy')).toBe('wait')
  })

  it('禁用与忙碌控件共用透明度和光标变量', () => {
    for (const { file, css } of sources) {
      for (const match of css.matchAll(/[^{}]*(?::disabled|\[aria-disabled[^\]]*\])[^{]*\{([^}]*)\}/g)) {
        const body = match[1]!
        const opacity = body.match(/opacity:\s*([^;]+);/)?.[1]?.trim()
        if (opacity) expect(opacity, `${file} ${match[0]}`).toBe('var(--opacity-disabled)')
        const cursor = body.match(/cursor:\s*([^;]+);/)?.[1]?.trim()
        if (cursor) {
          expect(['var(--cursor-disabled)', 'var(--cursor-busy)'], `${file} ${cursor}`).toContain(cursor)
        }
      }
      expect(css, file).not.toMatch(/opacity:\s*(?:0?\.(?:35|5|55|6|65)|0\.65)/)
      expect(css, file).not.toMatch(/cursor:\s*not-allowed/)
    }
  })

  it('幽灵按钮和菜单悬停用 hover，按下与展开用 active', () => {
    expect(appCss).toMatch(/\.toolbar-button:hover:not\(:disabled\):not\(\[aria-disabled="true"\]\):not\(\[aria-expanded="true"\]\) \{[^}]*background: var\(--color-hover\);/)
    expect(appCss).toMatch(/\.toolbar-button:active:not\(:disabled\):not\(\[aria-disabled="true"\]\):not\(\[aria-expanded="true"\]\) \{[^}]*background: var\(--color-active\);/)
    expect(appCss).toMatch(/\.secondary-button:hover:not\(:disabled\) \{[^}]*background: var\(--color-hover\);/)
    expect(appCss).toMatch(/\.secondary-button:active:not\(:disabled\) \{[^}]*background: var\(--color-active\);/)
    expect(appCss).toMatch(/\.selection-toolbar button:hover:not\(:disabled\) \{[^}]*background: var\(--color-hover\);/)
    expect(appCss).toMatch(/\.theme-option:active \{[^}]*background: var\(--color-active\);/)
    expect(appCss).toMatch(/\.annotation-trigger\[aria-expanded(?:=true|="true")\] \{[^}]*color: var\(--color-accent\);[^}]*background: var\(--color-active\);/)
    expect(appCss).toMatch(/\.primary-button:active:not\(:disabled\):not\(\[aria-disabled="true"\]\) \{[^}]*transform: none;/)
  })
})
