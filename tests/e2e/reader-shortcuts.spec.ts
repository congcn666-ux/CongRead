import { _electron as electron, expect, test as base, type ElectronApplication, type Page } from '@playwright/test'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

const root = path.resolve(__dirname, '../..')
const packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string
const sample = '沿着长长的海岸线行走，直到远处的灯塔亮起。'.repeat(600) + '\n航海日志终章。'
const launch = (profile: string, source: string) => electron.launch({ executablePath, args: packaged ? [] : [root], env: {
  ...process.env, CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: profile, CONGREAD_E2E_IMPORT_PATH: source,
} })

const test = base.extend<{ readerApp: { app: ElectronApplication, page: Page } }>({
  readerApp: async ({}, use, info) => {
    const source = info.outputPath('快捷键样书.txt')
    await mkdir(path.dirname(source), { recursive: true })
    await writeFile(source, sample)
    const app = await launch(info.outputPath('profile'), source)
    let closed = false
    app.once('close', () => { closed = true })
    try {
      const page = await app.firstWindow()
      await page.getByRole('button', { name: '选择电子书' }).press('Enter')
      await page.getByRole('button', { name: '打开《快捷键样书》' }).press('Enter')
      await expect(page.locator('.text-block').first()).toBeVisible()
      await use({ app, page })
    } finally { if (!closed) await app.close() }
  },
})

test('沉浸隐藏工具栏，键盘可开关侧栏和唤回，窗口保持普通模式', async ({ readerApp: { app, page } }, info) => {
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(760, 560))
  const reader = page.getByTestId('reader-scroll')
  const trigger = page.getByRole('button', { name: '沉浸', exact: true })
  const recall = page.getByRole('button', { name: '退出沉浸，显示工具栏' })
  const tasks = page.getByRole('region', { name: '后台任务' })
  await expect(tasks).toContainText('最近任务')
  await trigger.press('Enter')
  await expect(reader).toBeFocused()
  await expect(page.locator('.reader-toolbar')).toBeHidden()
  await expect(tasks).toBeHidden()
  await expect.poll(() => reader.evaluate(el => el.clientHeight)).toBe(await page.evaluate(() => innerHeight))
  await expect.poll(() => reader.evaluate(el => el.getBoundingClientRect().top)).toBe(0)
  expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isFullScreen())).toBe(false)
  await page.screenshot({ path: info.outputPath('immersive.png') })
  await page.keyboard.press('Control+f')
  await expect(page.getByRole('region', { name: '书内搜索' })).toBeVisible()
  expect(await page.locator('.book-search-heading h2').evaluate(el =>
    el.getBoundingClientRect().left >= document.querySelector('.toolbar-recall')!.getBoundingClientRect().right)).toBe(true)
  await page.keyboard.press('Escape')
  await expect(reader).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(recall).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(trigger).toBeFocused()
  await expect(tasks).toBeVisible()
  await page.keyboard.press('Control+i')
  await expect(reader).toBeFocused()
  await page.keyboard.press('Control+i')
  await expect(trigger).toBeFocused()
})

test('快速全屏切换后在沉浸全屏中关闭窗口，冷启动恢复书末和普通工具栏', async ({ readerApp: { app, page } }, info) => {
  const reader = page.getByTestId('reader-scroll')
  const main = page.locator('.reader-page')
  await reader.press('Control+i')
  await expect(main).toHaveAttribute('data-immersive', 'true')
  await reader.focus()
  for (let i = 0; i < 5; i++) await page.keyboard.press('F11')
  await expect(main).toHaveAttribute('data-fullscreen', 'true')
  await expect.poll(() => app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]
    return [win.isFullScreen(), win.isFocused()]
  })).toEqual([true, false])
  await reader.press('End')
  await expect.poll(() => reader.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(1)
  await expect(reader.getByText('航海日志终章。')).toBeInViewport()
  const closed = app.waitForEvent('close')
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close())
  await closed
  const restarted = await launch(info.outputPath('profile'), info.outputPath('快捷键样书.txt'))
  try {
    const reopened = await restarted.firstWindow()
    const open = reopened.getByRole('button', { name: '打开《快捷键样书》' })
    await expect(open).toBeVisible()
    expect(await reopened.evaluate(() => window.congRead.listBooks()))
      .toMatchObject({ ok: true, value: [{ progress: { anchorOffset: sample.length, percentage: 100 } }] })
    await open.press('Enter')
    await expect(reopened.locator('.reader-toolbar')).toBeVisible()
    await expect(reopened.locator('.reader-page')).toHaveAttribute('data-fullscreen', 'false')
    expect(await restarted.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isFullScreen())).toBe(false)
    const restored = reopened.getByTestId('reader-scroll')
    await expect(restored.getByText('航海日志终章。')).toBeInViewport()
    await expect.poll(() => restored.evaluate(el => Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop))).toBeLessThan(1)
  } finally { await restarted.close() }
})

test('阅读移动只滚动一次，原生按钮保留空格操作', async ({ readerApp: { page } }) => {
  const reader = page.getByTestId('reader-scroll')
  await reader.focus()
  // The task panel can change height while the imported book is indexed.
  await reader.evaluate(el => el.addEventListener('keydown', () => {
    el.dataset.before = String(el.scrollTop)
    el.dataset.height = String(el.clientHeight)
  }))
  const top = () => reader.evaluate(async el => {
    await new Promise(requestAnimationFrame)
    await new Promise(requestAnimationFrame)
    return el.scrollTop
  })
  await top()
  for (const [key, direction] of [
    ['ArrowUp', -1], ['ArrowDown', 1], ['PageDown', 1], ['PageUp', -1],
    ['ArrowRight', 1], ['ArrowLeft', -1], ['Space', 1], ['Shift+Space', -1],
  ] as const) {
    await page.keyboard.press(key)
    const { before, height } = await reader.evaluate(el => ({ ...el.dataset }))
    const step = key === 'ArrowDown' || key === 'ArrowUp' ? 36 : Number(height) - 36
    const expected = Math.max(0, Number(before) + direction * step)
    expect(Math.abs(await top() - expected), key).toBeLessThan(1)
  }
  const beforeDialog = await top()
  await page.getByRole('button', { name: '主题', exact: true }).press('Space')
  await expect(page.getByRole('dialog', { name: '阅读主题' })).toBeVisible()
  expect(await top()).toBe(beforeDialog)
})

test('窄窗下 F1 和工具栏均可打开说明，Esc 与关闭按钮恢复原焦点', async ({ readerApp: { app, page } }, info) => {
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(760, 560))
  const reader = page.getByTestId('reader-scroll')
  const help = page.getByRole('dialog', { name: '阅读快捷键' })
  const trigger = page.getByRole('button', { name: '快捷键说明', exact: true })
  await reader.press('F1')
  const close = help.getByRole('button', { name: '关闭快捷键说明' })
  await expect(close).toBeFocused()
  await expect(help.locator('kbd').last()).toBeInViewport({ ratio: 1 })
  expect(await help.evaluate(el => el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth)).toBe(true)
  await page.screenshot({ path: info.outputPath('shortcuts-narrow.png') })
  await page.keyboard.press('Escape')
  await expect(reader).toBeFocused()
  await trigger.press('Enter')
  await close.press('Enter')
  await expect(trigger).toBeFocused()
})

test('中文组合输入保留候选文本，搜索框不触发全屏或切换侧栏', async ({ readerApp: { app, page } }) => {
  const reader = page.getByTestId('reader-scroll')
  await reader.press('Control+f')
  const input = page.getByRole('region', { name: '书内搜索' }).locator('input')
  await expect(input).toBeFocused()
  const session = await page.context().newCDPSession(page)
  await session.send('Input.imeSetComposition', { text: '海岸', selectionStart: 2, selectionEnd: 2 })
  await expect(input).toHaveValue('海岸')
  await session.send('Input.insertText', { text: '海岸线' })
  await session.detach()
  await expect(input).toHaveValue('海岸线')
  await page.keyboard.press('Control+b')
  await page.keyboard.press('F11')
  await page.keyboard.press('Space')
  await expect(input).toHaveValue('海岸线 ')
  await expect(input).toBeFocused()
  expect(await reader.evaluate(el => el.scrollTop)).toBe(0)
  expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isFullScreen())).toBe(false)
})

test('返回书架停用阅读命令，重进后按住字号键只执行一次', async ({ readerApp: { app, page } }) => {
  const open = page.getByRole('button', { name: '打开《快捷键样书》' })
  const reader = page.getByTestId('reader-scroll')
  for (const size of [22, 24]) {
    await page.getByRole('button', { name: '书架', exact: true }).press('Enter')
    await expect(open).toBeVisible()
    await page.keyboard.press('F11')
    await page.keyboard.press('Alt+=')
    await open.press('Enter')
    await reader.focus()
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isFullScreen())).toBe(false)
    await page.keyboard.down('Alt')
    await page.keyboard.down('=')
    await page.keyboard.down('=')
    await page.keyboard.up('=')
    await page.keyboard.up('Alt')
    await expect(reader.locator('article')).toHaveCSS('font-size', size + 'px')
    await expect.poll(() => page.evaluate(() => window.congRead.getSettings()))
      .toMatchObject({ ok: true, value: { fontSize: size } })
  }
})

test('全屏往返保留普通和最大化窗口边界，沉浸与全屏保持段内字符位置', async ({ readerApp: { app, page } }) => {
  const reader = page.getByTestId('reader-scroll')
  const bounds = () => app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]
    return { rect: win.getBounds(), normal: win.getNormalBounds(), maximized: win.isMaximized(), focused: win.isFocused() }
  })
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(760, 560))
  const original = await bounds()
  expect(original.maximized).toBe(false)
  expect(original.focused).toBe(false)
  await expect.poll(() => reader.evaluate(el => el.clientWidth)).toBeLessThan(800)
  await reader.click()
  const offset = await reader.evaluate(async scroll => {
    await new Promise(requestAnimationFrame)
    await new Promise(requestAnimationFrame)
    const node = scroll.querySelector('.text-block')!.firstChild!
    const range = document.createRange()
    const top = (i: number) => {
      range.setStart(node, i)
      range.setEnd(node, i + 1)
      return range.getBoundingClientRect().top
    }
    const y = top(810)
    let start = 810
    while (start && top(start - 1) === y) start--
    scroll.scrollTop += y - scroll.getBoundingClientRect().top
    return start
  })
  expect(offset).toBeGreaterThan(700)
  const saved = () => expect.poll(() => page.evaluate(async () => {
    const books = await window.congRead.listBooks()
    return books.ok && books.value[0].progress.anchorOffset
  })).toBe(offset)
  await saved()
  const anchored = (inset = 0) => expect.poll(() => reader.evaluate(async (scroll, [index, inset]) => {
    await new Promise(requestAnimationFrame)
    await new Promise(requestAnimationFrame)
    const node = scroll.querySelector('[data-index="0"]')?.firstChild
    if (!node) return Infinity
    const range = document.createRange()
    range.setStart(node, index)
    range.setEnd(node, index + 1)
    return Math.abs(range.getBoundingClientRect().top - scroll.getBoundingClientRect().top - inset)
  }, [offset, inset] as const)).toBeLessThan(3)
  for (const maximized of [false, true]) {
    if (maximized) await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].maximize())
    await expect.poll(bounds).toMatchObject({ maximized, normal: original.normal, focused: false })
    await anchored()
    const before = await bounds()
    await reader.press('Control+i')
    await expect(page.locator('.reader-toolbar')).toBeHidden()
    await anchored(64)
    await reader.press('F11')
    await expect(page.locator('.reader-page')).toHaveAttribute('data-fullscreen', 'true')
    await anchored()
    await reader.press('Escape')
    await expect.poll(bounds).toEqual(before)
    await anchored()
    await reader.press('Escape')
    await expect(page.locator('.reader-toolbar')).toBeVisible()
    await anchored()
  }
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].unmaximize())
  await expect.poll(bounds).toEqual(original)
  await anchored()
  await page.getByRole('button', { name: '书架', exact: true }).press('Enter')
  await expect(page.getByRole('button', { name: '打开《快捷键样书》' })).toBeVisible()
  await saved()
})

test('按钮和 F11 同步，Esc 逐层关闭帮助、侧栏、全屏和沉浸', async ({ readerApp: { app, page } }) => {
  const enter = page.getByRole('button', { name: '进入全屏' })
  const exit = page.getByRole('button', { name: '退出全屏' })
  const native = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isFullScreen())
  await enter.press('Enter')
  await expect(exit).toBeVisible()
  await expect.poll(native).toBe(true)
  await exit.press('Space')
  await expect(enter).toBeFocused()
  await expect.poll(native).toBe(false)
  await page.keyboard.press('F11')
  await expect(exit).toBeVisible()
  await page.keyboard.press('Control+i')
  await page.keyboard.press('Control+b')
  const bookmarks = page.getByRole('region', { name: '书签列表' })
  await expect(bookmarks).toBeVisible()
  await page.keyboard.press('F1')
  const help = page.getByRole('dialog', { name: '阅读快捷键' })
  await expect(help).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(help).toBeHidden()
  await expect(bookmarks).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(bookmarks).toBeHidden()
  expect(await native()).toBe(true)
  await page.keyboard.press('Escape')
  await expect.poll(native).toBe(false)
  await expect(page.locator('.reader-page')).toHaveAttribute('data-fullscreen', 'false')
  await expect(page.locator('.reader-toolbar')).toBeHidden()
  await page.screenshot({ path: path.join(root, 'out/q13-04/hidden.png') })
  await page.keyboard.press('Escape')
  await expect(enter).toBeVisible()
  await expect(page.getByRole('button', { name: '沉浸', exact: true })).toBeFocused()
  await page.screenshot({ path: path.join(root, 'out/q13-04/restored.png') })
  await page.keyboard.press('Escape')
  expect(await native()).toBe(false)
})

test('系统改变窗口全屏后阅读页保持同步，重新进书查询当前状态', async ({ readerApp: { app, page } }) => {
  const main = page.locator('.reader-page')
  const setNative = (value: boolean) => app.evaluate(({ BrowserWindow }, enabled) =>
    BrowserWindow.getAllWindows()[0].setFullScreen(enabled), value)
  await expect(main).toHaveAttribute('data-fullscreen', 'false')
  await setNative(true)
  await expect(main).toHaveAttribute('data-fullscreen', 'true')
  await page.getByRole('button', { name: '书架', exact: true }).press('Enter')
  await page.getByRole('button', { name: '打开《快捷键样书》' }).press('Enter')
  await expect(main).toHaveAttribute('data-fullscreen', 'true')
  await page.getByRole('button', { name: '沉浸', exact: true }).press('Enter')
  await setNative(false)
  await expect(main).toHaveAttribute('data-fullscreen', 'false')
  await expect(main).toHaveAttribute('data-immersive', 'true')
  expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isFocused())).toBe(false)
})

test('快捷键切换侧栏、调整正文字号并只切换当前窗口全屏', async ({ readerApp: { app, page } }) => {
  const reader = page.getByTestId('reader-scroll')
  await reader.press('Control+j')
  await expect(page.getByRole('navigation', { name: '书籍目录' })).toBeVisible()
  await page.keyboard.press('Control+b')
  await expect(page.getByRole('region', { name: '书签列表' })).toBeVisible()
  await expect(page.getByRole('navigation', { name: '书籍目录' })).toHaveCount(0)
  await page.keyboard.press('Control+f')
  await expect(page.getByRole('region', { name: '书内搜索' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(reader).toBeFocused()
  await page.keyboard.press('Alt+=')
  await expect(reader.locator('article')).toHaveCSS('font-size', '22px')
  await page.keyboard.press('Alt+-')
  await expect(reader.locator('article')).toHaveCSS('font-size', '20px')
  const state = () => app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]
    return { fullscreen: win.isFullScreen(), focused: win.isFocused(), zoom: win.webContents.getZoomFactor() }
  })
  for (const fullscreen of [true, false]) {
    await page.keyboard.press('F11')
    await expect.poll(state).toEqual({ fullscreen, focused: false, zoom: 1 })
  }
})

test('Q13-02 目录开合后同一段内的原句仍可见', async ({ readerApp: { page, app } }) => {
  const reader = page.getByTestId('reader-scroll')
  const directory = page.getByRole('navigation', { name: '书籍目录' })
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1180, 800))
  await reader.evaluate(el => { el.scrollTop = 720 })
  const offset = await reader.evaluate(async el => {
    await new Promise(requestAnimationFrame)
    await new Promise(requestAnimationFrame)
    const view = el.getBoundingClientRect()
    const range = document.caretRangeFromPoint(view.left + view.width / 2, view.top + 140)!
    if (range.startContainer !== el.querySelector('[data-index="0"]')?.firstChild) throw Error('未命中正文')
    return range.startOffset
  })
  expect(offset).toBeGreaterThan(0)
  const verify = async (state: string) => {
    await expect.poll(() => reader.evaluate(async (el, offset) => {
      await new Promise(requestAnimationFrame)
      await new Promise(requestAnimationFrame)
      const node = el.querySelector('[data-index="0"]')!.firstChild!
      const range = document.createRange()
      range.setStart(node, offset)
      range.setEnd(node, offset + 1)
      const box = range.getBoundingClientRect()
      const view = el.getBoundingClientRect()
      return box.top >= view.top && box.bottom <= view.bottom &&
        document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === node.parentElement
    }, offset)).toBe(true)
    await page.screenshot({ path: path.join(root, 'out/q13-02', state + '.png') })
  }
  await verify('before')
  await reader.press('Control+j')
  await expect(directory).toBeVisible()
  await verify('open')
  await page.keyboard.press('Escape')
  await expect(directory).toBeHidden()
  await verify('closed')
})

test('Q15 阅读主题菜单显隐不移动正文', async ({ readerApp: { page } }) => {
  const trigger = page.getByRole('button', { name: '主题', exact: true })
  const dialog = page.getByRole('dialog', { name: '阅读主题' })
  const first = page.getByTestId('reader-scroll').locator('.text-block').first()
  await expect(first).toBeVisible()
  const bounds = await first.boundingBox()
  await page.screenshot({ path: path.join(root, 'out/q15-01/before.png') })
  await trigger.press('Enter')
  await expect(dialog).toBeVisible()
  expect(await first.boundingBox()).toEqual(bounds)
  await page.screenshot({ path: path.join(root, 'out/q15-01/menu.png') })
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(trigger).toBeFocused()
  expect(await first.boundingBox()).toEqual(bounds)
  await page.screenshot({ path: path.join(root, 'out/q15-01/restored.png') })
})

test('Q15 连续滚动时进度条不排队过渡', async ({ readerApp: { page } }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const reader = page.getByTestId('reader-scroll')
  await expect(reader).toBeVisible()
  const result = await reader.evaluate(async el => {
    const bar = document.querySelector('.reading-progress-track span')!
    const frame = () => new Promise<number>(resolve => requestAnimationFrame(resolve))
    const intervals = []
    let previous = await frame()
    for (let i = 1; i <= 20; i++) {
      el.scrollTop = i * 100
      const now = await frame()
      intervals.push(now - previous)
      previous = now
    }
    await frame()
    return { intervals, transition: getComputedStyle(bar).transitionDuration,
      animations: bar.getAnimations().length, width: bar.getBoundingClientRect().width }
  })
  const dir = path.join(root, 'out/q15-02')
  await mkdir(dir, { recursive: true })
  await writeFile(path.join(dir, 'frames.json'), JSON.stringify(result))
  await page.screenshot({ path: path.join(dir, 'scroll.png') })
  expect(result.width).toBeGreaterThan(0)
  expect(result.transition).toBe('0s')
  expect(result.animations).toBe(0)
})

test('Q15 减少动态效果时书架卡片即时切换', async ({ readerApp: { page } }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.getByRole('button', { name: '书架', exact: true }).press('Enter')
  const card = page.locator('.book-card').first()
  await expect(card).toHaveCSS('transition-property', 'transform')
  await expect(card).toHaveCSS('transition-duration', '0.16s')
  await page.screenshot({ path: path.join(root, 'out/q15-03/before.png') })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await card.hover()
  await expect(card).toHaveCSS('transition-duration', '0s')
  await expect(card).not.toHaveCSS('transform', 'none')
  expect(await card.evaluate(el => el.getAnimations({ subtree: true }).length)).toBe(0)
  await page.screenshot({ path: path.join(root, 'out/q15-03/reduced.png') })
})

test('Q15 连续分页即时到达目标页且没有动画积压', async ({ readerApp: { page } }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.getByRole('button', { name: '排版', exact: true }).press('Enter')
  const mode = page.getByRole('radio', { name: '左右分页' })
  await mode.press('Enter')
  await expect(mode).toBeEnabled()
  await mode.press('Escape')
  const reader = page.getByTestId('reader-scroll')
  await expect(page.getByRole('button', { name: '下一页', exact: true })).toBeEnabled()
  const counter = page.locator('.reader-page-footer span')
  await expect(counter).toHaveText(/^第 1 \//)
  await page.screenshot({ path: path.join(root, 'out/q15-04/before.png') })
  await reader.focus()
  for (const key of ['PageDown', 'PageUp']) {
    for (let i = 0; i < 5; i++) await page.keyboard.press(key)
    expect(await counter.textContent()).toMatch(key === 'PageDown' ? /^第 6 \// : /^第 1 \//)
    expect(await reader.evaluate(el => el.getAnimations({ subtree: true }).length)).toBe(0)
    await page.screenshot({ path: path.join(root, 'out/q15-04', key + '.png') })
  }
})
