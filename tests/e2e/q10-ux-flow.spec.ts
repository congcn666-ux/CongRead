import { _electron as electron, expect, test, type Page, type TestInfo } from '@playwright/test'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pdfFixture } from '../fixtures/pdf'

const root = path.resolve(__dirname, '../..')
const packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string

async function setup(info: TestInfo) {
  const profile = info.outputPath('profile')
  const folder = info.outputPath('books')
  await mkdir(profile, { recursive: true })
  await mkdir(folder, { recursive: true })
  const padding = '青松翠竹间有清风徐来，山泉叮咚作响。\n\n'.repeat(80)
  const text = `第一章 星河启航\n\n${padding}船队穿越星河灯塔，驶向辽阔海面。\n\n${padding}星霜线索藏在末章。\n`
  const txt = path.join(folder, '山海旧录.txt')
  const pdf = path.join(folder, '手册样张.pdf')
  await writeFile(txt, text, 'utf8')
  await writeFile(pdf, pdfFixture('outline'), 'utf8')
  const launch = () => electron.launch({
    executablePath,
    args: packaged ? [] : [root],
    env: {
      ...process.env,
      CONGREAD_E2E_MODE: '1',
      CONGREAD_E2E_USER_DATA: profile,
      CONGREAD_E2E_IMPORT_PATH: '',
    },
  })
  return { profile, txt, pdf, text, launch }
}

async function active(page: Page) {
  return page.evaluate(() => {
    const el = document.activeElement
    return {
      tag: el?.tagName ?? null,
      testId: el instanceof HTMLElement ? el.dataset.testid ?? null : null,
      label: el instanceof HTMLElement ? el.getAttribute('aria-label') : null,
      text: el instanceof HTMLElement ? el.textContent?.trim().slice(0, 40) ?? '' : '',
    }
  })
}

test('Q10-04 导入、续读、搜索回跳的焦点与操作对照', async ({}, info) => {
  test.setTimeout(90_000)
  const { txt, pdf, text, launch } = await setup(info)
  const after = path.join(root, 'out', 'q10-after')
  await mkdir(after, { recursive: true })
  const app = await launch()
  try {
    const page = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1180, 800))
    await app.evaluate(({ dialog }, paths) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: paths })) as typeof dialog.showOpenDialog
    }, [txt, pdf])

    await page.getByRole('button', { name: '选择电子书' }).click()
    const openTxt = page.getByRole('button', { name: '打开《山海旧录》' })
    await expect(openTxt).toBeVisible({ timeout: 15_000 })
    await expect(openTxt).toBeFocused()
    await expect(page.getByRole('button', { name: '删除《山海旧录》' })).toHaveText('删除')
    await page.screenshot({ path: path.join(after, '01-shelf-after-import-1180.png') })

    await openTxt.press('Enter')
    const reader = page.getByTestId('reader-scroll')
    await expect(reader).toBeVisible()
    await expect(reader).toBeFocused()
    await page.screenshot({ path: path.join(after, '02-reader-txt-focused-1180.png') })

    await page.keyboard.press('Control+f')
    const panel = page.getByRole('region', { name: '书内搜索' })
    await panel.getByLabel('搜索正文', { exact: true }).fill('星霜线索')
    await panel.getByLabel('搜索正文', { exact: true }).press('Enter')
    await expect(panel.getByRole('status', { name: '搜索状态' })).toContainText('共 1 处匹配', { timeout: 15_000 })
    await panel.getByRole('button', { name: '下一项' }).click()
    await expect(panel.getByRole('button', { name: '返回原位置' })).toBeVisible()
    await page.screenshot({ path: path.join(after, '03-search-return-origin-1180.png') })
    const jumped = Number(await page.getByRole('progressbar', { name: '阅读进度' }).getAttribute('aria-valuenow'))
    expect(jumped).toBeGreaterThan(40)
    await panel.getByRole('button', { name: '返回原位置' }).click()
    await expect.poll(async () => Number(await page.getByRole('progressbar', { name: '阅读进度' }).getAttribute('aria-valuenow'))).toBeLessThan(10)
    await page.keyboard.press('Escape')
    await expect(panel).toHaveCount(0)
    await expect(reader).toBeFocused()
    await page.keyboard.press('Space')
    await expect(page.getByRole('region', { name: '书内搜索' })).toHaveCount(0)

    await page.getByRole('button', { name: /书架/ }).click()
    await expect(openTxt).toBeFocused()

    const openPdf = page.getByRole('button', { name: '打开《手册样张》' })
    await openPdf.click()
    const pdfReader = page.getByRole('region', { name: 'PDF 阅读' })
    await expect(pdfReader).toBeVisible({ timeout: 15_000 })
    await expect(pdfReader).toBeFocused()
    await expect(page.getByTestId('pdf-page-indicator')).toHaveText('第 1 / 3 页')
    await page.keyboard.press('PageDown')
    await expect(page.getByTestId('pdf-page-indicator')).toHaveText('第 2 / 3 页')
    await page.screenshot({ path: path.join(after, '04-pdf-keyboard-page-1180.png') })
    await page.getByRole('button', { name: /书架/ }).click()
    await expect(openPdf).toBeFocused()

    await expect.poll(async () => {
      const books = await page.evaluate(() => window.congRead.listBooks())
      if (!books.ok) return ''
      const txtBook = books.value.find(item => item.title === '山海旧录')
      if (!txtBook) return ''
      const status = await page.evaluate(id => window.congRead.search.status({ schemaVersion: 1, bookId: id }), txtBook.id)
      return status.ok ? status.value.state : ''
    }, { timeout: 20_000 }).toBe('ready')

    await page.getByRole('button', { name: '全库搜索' }).click()
    await page.getByRole('searchbox', { name: '全书库搜索关键词' }).fill('星霜线索')
    const hit = page.getByRole('button', { name: /星霜线索/ })
    await expect(hit).toBeVisible({ timeout: 10_000 })
    await page.screenshot({ path: path.join(after, '05-library-search-results-1180.png') })
    await hit.click()
    await expect(page.getByRole('heading', { name: '山海旧录' })).toBeVisible({ timeout: 10_000 })
    await expect(page.getByRole('button', { name: /搜索结果/ })).toBeVisible()
    await page.getByRole('button', { name: /搜索结果/ }).click()
    await expect(page.getByRole('heading', { name: '全书库搜索' })).toBeVisible()
    await expect(page.getByRole('searchbox', { name: '全书库搜索关键词' })).toHaveValue('星霜线索')
    await expect(hit).toBeVisible()
    await page.screenshot({ path: path.join(after, '06-return-library-search-1180.png') })

    const books = await page.evaluate(() => window.congRead.listBooks())
    if (!books.ok) throw new Error('无法读取书架')
    const txtBook = books.value.find(item => item.title === '山海旧录')!
    expect(text.includes('星霜线索')).toBe(true)
    expect(txtBook.id).toBeTruthy()
    expect(await active(page)).toBeTruthy()
  } finally {
    await app.close()
  }
})

test('Q18 只用键盘导入、阅读并返回原书', async ({}, info) => {
  const { txt, launch } = await setup(info)
  const app = await launch()
  try {
    const page = await app.firstWindow()
    await app.evaluate(({ dialog }, file) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] })
    }, txt)
    const tabTo = async (name: string, key = 'Tab') => {
      const button = page.getByRole('button', { name, exact: true })
      await expect(button).toBeVisible()
      for (let i = 0; i < 24; i++) {
        if (await button.evaluate(el => el === document.activeElement)) break
        await page.keyboard.press(key)
      }
      await expect(button).toBeFocused()
      await expect(button).toBeInViewport()
    }
    await tabTo('选择电子书')
    await page.screenshot({ path: path.join(root, 'out/q18-01/picker.png') })
    await page.keyboard.press('Enter')
    const card = page.getByRole('button', { name: '打开《山海旧录》' })
    await expect(card).toBeFocused()
    await page.keyboard.press('Enter')
    const reader = page.getByTestId('reader-scroll')
    await expect(reader).toBeFocused()
    await page.keyboard.press('PageDown')
    await expect.poll(() => reader.evaluate(el => el.scrollTop)).toBeGreaterThan(0)
    await page.screenshot({ path: path.join(root, 'out/q18-01/reading.png') })
    await tabTo('书架', 'Shift+Tab')
    await page.keyboard.press('Enter')
    await expect(card).toBeFocused()
    await page.screenshot({ path: path.join(root, 'out/q18-01/returned.png') })
  } finally {
    await app.close()
  }
})

test('Q18 核对读屏控件名称及导入错误的即时播报属性', async ({}, info) => {
  const { txt, launch } = await setup(info)
  const app = await launch()
  try {
    const page = await app.firstWindow()
    await app.evaluate(({ dialog }, file) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] })
    }, txt + '.missing.txt')
    const pick = page.getByRole('button', { name: '选择电子书' })
    await expect(pick).toBeVisible()
    const session = await page.context().newCDPSession(page)
    await session.send('Accessibility.enable')
    const tree = async () => (await session.send('Accessibility.getFullAXTree')).nodes.filter(node => !node.ignored)
    const buttons = (await tree()).filter(node => node.role?.value === 'button')
    expect(buttons.map(node => node.name?.value)).toEqual(expect.arrayContaining(['选择电子书', '导入文件夹', '添加离线示例《过桥的风》']))
    expect(buttons.every(node => node.name?.value.trim())).toBe(true)
    await page.screenshot({ path: path.join(root, 'out/q18-02/before.png') })
    await pick.press('Enter')
    const alert = page.getByRole('alert')
    await expect(alert).toBeVisible()
    const nodes = await tree()
    const live = nodes.find(node => node.role?.value === 'alert')
    expect(live?.properties?.find(property => property.name === 'live')?.value.value).toBe('assertive')
    await expect(alert.getByRole('button', { name: '关闭错误提示' })).toBeVisible()
    await writeFile(path.join(root, 'out/q18-02/alert.json'), JSON.stringify(live, null, 2))
    await page.screenshot({ path: path.join(root, 'out/q18-02/error.png') })
    await session.detach()
  } finally {
    await app.close()
  }
})

test('Q18 高对比度下筛选选中状态独立于键盘焦点', async ({}, info) => {
  const { txt, launch } = await setup(info)
  const app = await launch()
  try {
    const page = await app.firstWindow()
    await page.getByRole('button', { name: '选择电子书' }).waitFor()
    await page.emulateMedia({ forcedColors: 'active' })
    await app.evaluate(({ dialog }, file) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] })
    }, txt)
    await page.getByRole('button', { name: '选择电子书' }).press('Enter')
    const filter = page.getByRole('button', { name: '未读', exact: true })
    await filter.press('Enter')
    await expect(filter).toHaveAttribute('aria-pressed', 'true')
    await page.keyboard.press('Shift+Tab')
    await expect(filter).not.toBeFocused()
    await page.screenshot({ path: path.join(root, 'out/q18-03/selected.png') })
    const focused = page.locator(':focus-visible')
    await expect(focused).toBeInViewport()
    await expect(focused).not.toHaveCSS('outline-style', 'none')
    await expect(filter).toHaveCSS('text-decoration-line', 'underline')
  } finally {
    await app.close()
  }
})

test('Q18 模拟跨屏变更像素比例时弹窗与正文焦点不丢失', async ({}, info) => {
  const { txt, launch } = await setup(info)
  const app = await launch()
  try {
    const page = await app.firstWindow()
    await app.evaluate(({ dialog }, file) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] })
    }, txt)
    await page.getByRole('button', { name: '选择电子书' }).press('Enter')
    await page.getByRole('button', { name: '打开《山海旧录》' }).press('Enter')
    const reader = page.getByTestId('reader-scroll')
    await expect(reader).toBeFocused()
    const session = await page.context().newCDPSession(page)
    const help = page.getByRole('dialog', { name: '阅读快捷键' })
    const close = help.getByRole('button', { name: '关闭快捷键说明' })
    await page.keyboard.press('F1')
    for (const scale of [1, 1.5, 1]) {
      const width = Math.round(1200 / scale), height = Math.round(900 / scale)
      await session.send('Emulation.setDeviceMetricsOverride', {
        width, height, screenWidth: width, screenHeight: height, deviceScaleFactor: scale, mobile: false,
      })
      await expect.poll(() => page.evaluate(() => devicePixelRatio)).toBeCloseTo(scale, 5)
      await expect(close).toBeFocused()
      await expect(help).toBeInViewport({ ratio: 1 })
      await expect(close).toBeInViewport({ ratio: 1 })
      await page.screenshot({ path: path.join(root, 'out/q18-04/help-' + scale + '.png') })
      await page.keyboard.press('Escape')
      await expect(reader).toBeFocused()
      await expect(reader.getByText('第一章 星河启航')).toBeInViewport()
      expect(await reader.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
      await page.screenshot({ path: path.join(root, 'out/q18-04/text-' + scale + '.png') })
      await page.keyboard.press('F1')
    }
    await session.send('Emulation.clearDeviceMetricsOverride')
    await session.detach()
  } finally {
    await app.close()
  }
})
