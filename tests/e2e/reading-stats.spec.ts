import { _electron as electron, expect, test } from '@playwright/test'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import { mkdir, writeFile } from 'node:fs/promises'

const root = path.resolve(__dirname, '../..')
const packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string

test('在统计页切换期间并查看本地阅读汇总，返回书架后恢复焦点', async ({}, info) => {
  test.setTimeout(60_000)
  const profile = info.outputPath('profile')
  const source = info.outputPath('山行.txt')
  await mkdir(profile, { recursive: true })
  await writeFile(source, '无人经过的小径。'.repeat(200))
  const launch = () => electron.launch({ executablePath, args: packaged ? [] : [root],
    env: { ...process.env, CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: profile, CONGREAD_E2E_IMPORT_PATH: source } })
  const initial = await launch()
  try {
    const page = await initial.firstWindow()
    await page.getByRole('button', { name: '选择电子书' }).press('Enter')
    await expect(page.getByRole('heading', { name: '山行' })).toBeVisible()
    expect(await page.evaluate(() => window.congRead.stats.summary({ range: 'all' })))
      .toEqual({ ok: true, value: { days: [], books: [], streak: 0, seconds: 0, characters: 0 } })

    const entry = page.getByRole('button', { name: '阅读统计', exact: true })
    const main = page.getByRole('main')
    const heading = main.getByRole('heading', { name: '阅读统计', exact: true })
    await entry.press('Enter')
    await expect(heading).toBeVisible()
    await expect(main.getByRole('button', { name: '最近 7 天', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await expect(main.getByText('这段时间还没有阅读记录')).toBeVisible()
    await main.getByRole('button', { name: '返回书架', exact: true }).click()
    await expect(heading).toBeHidden()
    await expect(entry).toBeFocused()

    await entry.click()
    await expect(heading).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(heading).toBeHidden()
    await expect(entry).toBeFocused()
  } finally { await initial.close() }

  const db = new DatabaseSync(path.join(profile, 'congread.sqlite'))
  const bookId = String(db.prepare('SELECT id FROM books').get()!.id)
  try {
    const insert = db.prepare(`INSERT INTO reading_sessions
      (id, book_id, started_at, last_activity_at, ended_at, active_seconds, estimated_characters)
      VALUES (?, ?, ?, ?, ?, 60, 350)`)
    for (let i = 1; i <= 31; i++) {
      const date = new Date()
      date.setDate(date.getDate() - i)
      date.setHours(12, 0, 0, 0)
      const start = date.toISOString()
      insert.run('stats-' + i, bookId, start, start, new Date(date.getTime() + 60000).toISOString())
    }
  } finally { db.close() }

  const reopened = await launch()
  try {
    expect(await reopened.evaluate(({ app }) => app.isPackaged)).toBe(packaged)
    const page = await reopened.firstWindow()
    const external: string[] = []
    page.on('request', request => {
      if (/^https?:/.test(request.url())) external.push(request.method())
    })
    page.on('websocket', () => external.push('websocket'))
    await expect(page.getByRole('heading', { name: '山行' })).toBeVisible()
    for (const [range, count] of [[7, 6], [30, 29], ['all', 31]] as const) {
      const result = await page.evaluate(value => window.congRead.stats.summary({ range: value }), range)
      if (!result.ok) throw new Error(result.error.message)
      expect(result.value.days).toHaveLength(range === 'all' ? 31 : range)
      expect(result.value).toEqual({
        seconds: count * 60, characters: count * 350, streak: 31, days: expect.any(Array),
        books: [{ bookId, title: '山行', percentage: 0, seconds: count * 60, characters: count * 350 }],
      })
    }

    await reopened.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1120, 760))
    await page.getByRole('button', { name: '阅读统计', exact: true }).press('Enter')
    const main = page.getByRole('main')
    await expect(main.getByRole('heading', { name: '阅读统计', exact: true })).toBeVisible()
    const recent = main.getByRole('button', { name: '最近 7 天', exact: true })
    const monthly = main.getByRole('button', { name: '最近 30 天', exact: true })
    const all = main.getByRole('button', { name: '全部时间', exact: true })
    const trend = main.getByRole('region', { name: '阅读趋势', exact: true })
    const progress = main.getByRole('region', { name: '书籍进度', exact: true })
    await expect(recent).toHaveAttribute('aria-pressed', 'true')
    await expect(monthly).toHaveAttribute('aria-pressed', 'false')
    await expect(all).toHaveAttribute('aria-pressed', 'false')
    await expect(main.getByText('6 分钟', { exact: true }).first()).toBeVisible()
    await expect(main.getByText('2,100', { exact: true }).first()).toBeVisible()
    await expect(main.getByText('31 天', { exact: true })).toBeVisible()
    await expect(trend).toBeVisible()
    await expect(progress.getByText('山行', { exact: true })).toBeVisible()

    const dates = trend.getByRole('button')
    await expect(dates).toHaveCount(7)
    await expect(dates.last()).toHaveAttribute('aria-pressed', 'true')
    await dates.last().press('ArrowLeft')
    await expect(dates.nth(5)).toBeFocused()
    await expect(dates.nth(5)).toHaveAttribute('aria-pressed', 'true')
    await dates.nth(5).press('ArrowRight')
    await expect(dates.last()).toBeFocused()
    await expect(dates.last()).toHaveAttribute('aria-pressed', 'true')
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await page.screenshot({ path: info.outputPath('stats.png') })

    await monthly.press('Enter')
    await expect(monthly).toHaveAttribute('aria-pressed', 'true')
    await expect(recent).toHaveAttribute('aria-pressed', 'false')
    await expect(main.getByText('29 分钟', { exact: true }).first()).toBeVisible()
    await all.press('Enter')
    await expect(all).toHaveAttribute('aria-pressed', 'true')
    await expect(monthly).toHaveAttribute('aria-pressed', 'false')
    await expect(main.getByText('31 分钟', { exact: true }).first()).toBeVisible()
    await expect(dates.last()).toHaveAttribute('aria-pressed', 'true')
    await expect(main.getByText('31 天', { exact: true })).toBeVisible()

    await reopened.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(760, 560))
    await page.emulateMedia({ colorScheme: 'dark' })
    await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe('dark')
    await expect.poll(() => page.evaluate(() => innerWidth)).toBeLessThanOrEqual(760)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    expect(await main.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true)
    await expect.poll(() => trend.evaluate(el => {
      const bounds = el.getBoundingClientRect()
      const viewport = el.closest('main')!.getBoundingClientRect()
      return bounds.top >= viewport.top && bounds.bottom <= viewport.bottom
    })).toBe(true)
    await expect(trend).toBeInViewport({ ratio: 1 })
    await page.screenshot({ path: info.outputPath('stats-narrow.png') })
    // Reserve additional vertical space for the background task panel.
    await main.evaluate(el => { el.style.maxHeight = '350px' })
    await page.screenshot({ path: info.outputPath('stats-compact.png') })
    await expect(trend).toBeInViewport({ ratio: 1 })
    await main.evaluate(el => { el.style.removeProperty('max-height') })
    await recent.press('Enter')
    await expect(main.getByText('6 分钟', { exact: true })).toBeVisible()
    const clear = main.getByRole('button', { name: '清除统计', exact: true })
    const confirm = page.getByRole('dialog', { name: '清除全部阅读统计？' })
    await clear.press('Enter')
    await expect(confirm.getByRole('button', { name: '取消' })).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(confirm).toBeHidden()
    await expect(clear).toBeFocused()
    await expect(main.getByText('31 天')).toBeVisible()
    await clear.press('Enter')
    await confirm.getByRole('button', { name: '确认清除' }).press('Enter')
    await expect(main.getByText('已清除全部阅读统计。')).toBeVisible()
    await expect(main.getByText('这段时间还没有阅读记录')).toBeVisible()
    await all.press('Enter')
    await expect(main.getByText('这段时间还没有阅读记录')).toBeVisible()
    await main.getByRole('button', { name: '返回书架' }).press('Enter')
    await expect(page.getByRole('button', { name: '打开《山行》' })).toBeVisible()
    expect(external).toEqual([])
  } finally { await reopened.close() }
})
