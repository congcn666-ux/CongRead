import { _electron as electron, expect, test, type Locator, type Page } from '@playwright/test'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

const root = path.resolve(__dirname, '../..')
const packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string

async function tokenColor(page: Page, name: string) {
  return page.evaluate((token) => {
    const probe = document.createElement('div')
    probe.style.background = `var(${token})`
    document.body.append(probe)
    const value = getComputedStyle(probe).backgroundColor
    probe.remove()
    return value
  }, name)
}

async function sample(target: Locator) {
  return target.evaluate(async (node) => {
    await Promise.all(node.getAnimations().map((animation) => animation.finished.catch(() => undefined)))
    const style = getComputedStyle(node)
    return {
      background: style.backgroundColor,
      color: style.color,
      opacity: style.opacity,
      cursor: style.cursor,
      transform: style.transform,
    }
  })
}

async function press(page: Page, target: Locator) {
  const box = await target.boundingBox()
  expect(box).toBeTruthy()
  const x = box!.x + box!.width / 2
  const y = box!.y + box!.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  const pressed = await sample(target)
  await page.mouse.move(0, 0)
  await page.mouse.up()
  return pressed
}

test('Q11-05 按钮、菜单与弹窗共用悬停、按下、禁用和展开状态', async ({}, info) => {
  test.setTimeout(90_000)
  const data = info.outputPath('data')
  const source = info.outputPath('山海旧录.txt')
  const shots = path.join(root, 'out', 'q11-05')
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
    await expect(page.getByRole('button', { name: '选择电子书' })).toBeVisible({ timeout: 15_000 })

    const hover = await tokenColor(page, '--color-hover')
    const active = await tokenColor(page, '--color-active')
    const accent = await tokenColor(page, '--color-accent')
    const accentHover = await tokenColor(page, '--color-accent-hover')
    const tokens = await page.evaluate(() => {
      const style = getComputedStyle(document.documentElement)
      return {
        opacity: style.getPropertyValue('--opacity-disabled').trim(),
        disabled: style.getPropertyValue('--cursor-disabled').trim(),
        busy: style.getPropertyValue('--cursor-busy').trim(),
      }
    })
    expect(['0.55', '.55']).toContain(tokens.opacity)
    expect(tokens.disabled).toBe('default')
    expect(tokens.busy).toBe('wait')

    const importButton = page.getByRole('button', { name: '选择电子书' })
    await importButton.hover()
    const primaryHover = await sample(importButton)
    expect(primaryHover.background).toBe(accentHover)
    const primaryPress = await press(page, importButton)
    expect(primaryPress.transform === 'none' || primaryPress.transform === 'matrix(1, 0, 0, 1, 0, 0)').toBe(true)
    await page.screenshot({ path: path.join(shots, 'shelf-primary-hover-1180.png') })

    const stats = page.getByRole('button', { name: '阅读统计' })
    await stats.hover()
    expect((await sample(stats)).background).toBe(hover)
    expect((await press(page, stats)).background).toBe(active)

    await page.getByRole('button', { name: '主题' }).click()
    const dialog = page.getByRole('dialog', { name: '阅读主题' })
    await expect(dialog).toBeVisible()
    const reset = dialog.getByRole('button', { name: '恢复默认' })
    await expect(reset).toBeDisabled()
    const resetSample = await sample(reset)
    expect(Number(resetSample.opacity)).toBeCloseTo(0.55, 2)
    expect(resetSample.cursor).toBe('default')
    const close = dialog.getByRole('button', { name: '关闭', exact: true })
    await close.hover()
    expect((await sample(close)).background).toBe(hover)
    expect((await press(page, close)).background).toBe(active)
    await page.screenshot({ path: path.join(shots, 'theme-dialog-1180.png') })
    await close.click()
    await expect(dialog).toBeHidden()

    await page.getByRole('button', { name: '选择电子书' }).click()
    await page.getByRole('button', { name: '打开《山海旧录》' }).click()
    await expect(page.getByRole('heading', { name: '山海旧录' })).toBeVisible({ timeout: 15_000 })

    const search = page.getByRole('button', { name: '搜索', exact: true })
    await search.hover()
    expect((await sample(search)).background).toBe(hover)
    expect((await press(page, search)).background).toBe(active)
    await search.click()
    await expect(search).toHaveAttribute('aria-expanded', 'true')
    const searchOpen = await sample(search)
    expect(searchOpen.background).toBe(active)
    expect(searchOpen.color).toBe(accent)
    await page.screenshot({ path: path.join(shots, 'reader-search-open-1180.png') })
    await page.getByRole('button', { name: '关闭搜索' }).click()

    const annotations = page.getByRole('button', { name: '批注', exact: true })
    await annotations.click()
    await expect(annotations).toHaveAttribute('aria-expanded', 'true')
    const annotationOpen = await sample(annotations)
    expect(annotationOpen.background).toBe(active)
    expect(annotationOpen.color).toBe(accent)
    await annotations.click()

    const smaller = page.getByRole('button', { name: '减小字号' })
    for (let size = 20; size > 14; size -= 2) await smaller.click()
    await expect(smaller).toBeDisabled()
    const disabled = await sample(smaller)
    expect(Number(disabled.opacity)).toBeCloseTo(0.55, 2)
    expect(disabled.cursor).toBe('default')
    await page.screenshot({ path: path.join(shots, 'reader-disabled-font-1180.png') })

    await writeFile(path.join(shots, 'interaction-states.json'), JSON.stringify({
      tokens, hover, active, accent, accentHover, primaryHover, primaryPress, resetSample, searchOpen, annotationOpen, disabled,
    }, null, 2))
  } finally {
    await app.close()
  }
})
