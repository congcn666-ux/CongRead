import { _electron as electron, expect, test, type Page } from '@playwright/test'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

const root = path.resolve(__dirname, '../..')
const packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string

async function computed(page: Page, selector: string, property: string) {
  return page.locator(selector).first().evaluate((node, prop) => getComputedStyle(node).getPropertyValue(prop), property)
}

async function focusOutline(page: Page, target: ReturnType<Page['locator']>) {
  await target.evaluate((node) => (node as HTMLElement).focus())
  await page.keyboard.press('Tab')
  await page.keyboard.press('Shift+Tab')
  return target.evaluate((node) => {
    const style = getComputedStyle(node)
    return {
      active: document.activeElement === node,
      visible: node.matches(':focus-visible'),
      width: style.outlineWidth,
      style: style.outlineStyle,
      color: style.outlineColor,
      offset: style.outlineOffset,
    }
  })
}

function expectFocusRing(sample: Awaited<ReturnType<typeof focusOutline>>, label: string) {
  expect(sample.active, `${label} focused`).toBe(true)
  expect(sample.visible, `${label} focus-visible`).toBe(true)
  expect(sample.style, `${label} outline`).toBe('solid')
  expect(parseFloat(sample.width), `${label} outline width`).toBeGreaterThanOrEqual(2.5)
}

test('Q11-02 真实 Electron 核对字号、间距与统一焦点环', async ({}, info) => {
  test.setTimeout(60_000)
  const data = info.outputPath('data')
  const source = info.outputPath('山海旧录.txt')
  const shots = path.join(root, 'out', 'q11-02')
  await mkdir(data, { recursive: true })
  await mkdir(shots, { recursive: true })
  await writeFile(source, '第一章 起航\n\n青松翠竹间有清风徐来，山泉叮咚作响。\n\n船队穿越星河灯塔。\n', 'utf8')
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

    const tokens = await page.evaluate(() => {
      const style = getComputedStyle(document.documentElement)
      return {
        fontMd: style.getPropertyValue('--font-size-md').trim(),
        font2xl: style.getPropertyValue('--font-size-2xl').trim(),
        space4: style.getPropertyValue('--space-8').trim(),
        spaceShelf: style.getPropertyValue('--space-18').trim(),
        focusWidth: style.getPropertyValue('--focus-width').trim(),
        leadingBody: style.getPropertyValue('--leading-body').trim(),
      }
    })
    expect(tokens).toEqual({
      fontMd: '14px', font2xl: '18px', space4: '8px', spaceShelf: '18px', focusWidth: '3px', leadingBody: '1.6',
    })

    expect(await computed(page, '.subtitle', 'font-size')).toBe('15px')
    expect(await computed(page, '.book-details h3', 'font-size')).toBe('16px')
    expect(await computed(page, '.book-details p', 'font-size')).toBe('12px')
    expect(await computed(page, '.book-open', 'padding-top')).toBe('18px')
    expect(await computed(page, '.book-grid', 'gap')).toBe('18px')

    const shelfFocus = await focusOutline(page, page.getByRole('button', { name: '导入电子书' }))
    expectFocusRing(shelfFocus, 'shelf')
    await page.screenshot({ path: path.join(shots, 'shelf-focus-1180.png') })

    await page.getByRole('button', { name: '打开《山海旧录》' }).click()
    await expect(page.getByRole('heading', { name: '山海旧录' })).toBeVisible({ timeout: 15_000 })
    expect(await computed(page, '.reader-toolbar h1', 'font-size')).toBe('14px')
    expect(await computed(page, '.reader-content', 'font-size')).toBe('20px')

    const searchFocus = await focusOutline(page, page.locator('.search-trigger'))
    expectFocusRing(searchFocus, 'search')
    const readerFocus = await focusOutline(page, page.locator('.reader-scroll'))
    expectFocusRing(readerFocus, 'reader')
    expect(searchFocus.width).toBe(shelfFocus.width)
    expect(readerFocus.width).toBe(shelfFocus.width)
    await page.screenshot({ path: path.join(shots, 'reader-focus-1180.png') })

    await page.getByRole('button', { name: '搜索' }).click()
    await expect(page.getByLabel('搜索正文')).toBeVisible()
    const panelFocus = await focusOutline(page, page.locator('#book-search-input'))
    expectFocusRing(panelFocus, 'search-input')
    expect(panelFocus.width).toBe(shelfFocus.width)
    await page.screenshot({ path: path.join(shots, 'reader-search-focus-1180.png') })

    await writeFile(path.join(shots, 'design-tokens.json'), JSON.stringify({
      tokens, shelfFocus, searchFocus, readerFocus, panelFocus,
    }, null, 2))
  } finally {
    await app.close()
  }
})
