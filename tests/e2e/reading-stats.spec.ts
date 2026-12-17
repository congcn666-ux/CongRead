import { _electron as electron, expect, test } from '@playwright/test'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import { mkdir, writeFile } from 'node:fs/promises'

const root = path.resolve(__dirname, '../..')
const packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string

test('阅读统计只向页面提供选定期间的本地汇总，连续天数不受期间截断', async ({}, info) => {
  const profile = info.outputPath('profile')
  const source = info.outputPath('山行.txt')
  await mkdir(profile, { recursive: true })
  await writeFile(source, '无人经过的小径。'.repeat(200))
  const launch = () => electron.launch({ executablePath, args: packaged ? [] : [root],
    env: { ...process.env, CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: profile, CONGREAD_E2E_IMPORT_PATH: source } })
  const initial = await launch()
  try {
    const page = await initial.firstWindow()
    await page.getByRole('button', { name: '选择 TXT 文件' }).press('Enter')
    await expect(page.getByRole('heading', { name: '山行' })).toBeVisible()
    expect(await page.evaluate(() => window.congRead.stats.summary({ range: 'all' })))
      .toEqual({ ok: true, value: { days: [], books: [], streak: 0, seconds: 0, characters: 0 } })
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
  } finally { await reopened.close() }
})
