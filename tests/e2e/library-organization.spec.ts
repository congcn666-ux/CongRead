import { _electron as electron, expect, test, type Page } from '@playwright/test'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

const root = path.resolve(__dirname, '../..')
const packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged
  ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe')
  : require('electron') as string

async function expectTag(page: Page, keyword: string, count: number, status: 'finished' | 'unread' = 'finished') {
  const books = await page.evaluate(() => window.congRead.listBooks())
  if (!books.ok) throw new Error(books.error.message)
  const bookId = books.value[0]!.id
  await expect.poll(async () => {
    const result = await page.evaluate(input => window.congRead.search.query(input), { schemaVersion: 1 as const,
      scope: { kind: 'book' as const, bookId }, keyword, filters: { fields: ['tag' as const], statuses: [status] } })
    return result.ok && result.value.state === 'ready' ? result.value.total : -1
  }, { timeout: 15_000 }).toBe(count)
}

test('在窄窗整理和筛选书籍，重启后保留状态和标签，删除标签后书签仍可跳转', async ({}, info) => {
  test.setTimeout(60_000)
  const title = '书架整理样书'
  const line = '晨雾散开后，远处的桥显露在眼前。'
  const firstTag = '待读书会'
  const renamedTag = '读书会已讨论'
  const longTag = '值得重读的一段中文'.repeat(10)
  const source = info.outputPath(`${title}.txt`)
  const profile = info.outputPath('profile')
  await mkdir(info.outputDir, { recursive: true })
  await writeFile(source, `${line}\n\n${'沿岸的芦苇随风轻摇。\n\n'.repeat(100)}`)

  const launch = () => electron.launch({
    executablePath,
    args: packaged ? [] : [root],
    env: { ...process.env, CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: profile, CONGREAD_E2E_IMPORT_PATH: source },
  })
  const openBook = (page: Page) => page.getByRole('button', { name: `打开《${title}》`, exact: true })
  const openOrganizer = async (page: Page) => {
    await page.getByRole('button', { name: `整理《${title}》`, exact: true }).press('Enter')
    const organizer = page.getByRole('dialog', { name: '整理书籍', exact: true })
    await expect(organizer).toBeVisible()
    return organizer
  }

  const app = await launch()
  try {
    expect(await app.evaluate(({ app }) => app.isPackaged)).toBe(packaged)
    const page = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(760, 560))
    await page.getByRole('button', { name: '选择电子书', exact: true }).press('Enter')
    await openBook(page).press('Enter')
    await expect(page.getByTestId('reader-scroll').getByText(line, { exact: true })).toBeInViewport()
    await page.getByRole('button', { name: '添加书签', exact: true }).press('Enter')
    await expect(page.getByRole('status', { name: '书签状态' })).toHaveText('已添加书签')
    await page.getByRole('button', { name: '书架', exact: true }).press('Enter')

    const organizer = await openOrganizer(page)
    const status = organizer.getByRole('combobox', { name: '阅读状态', exact: true })
    await expect(organizer.getByRole('checkbox')).toHaveCount(0)
    await status.selectOption('finished')
    const tagName = organizer.getByRole('textbox', { name: '标签名称', exact: true })
    for (const tag of [firstTag, longTag]) {
      await tagName.fill(tag)
      await organizer.getByRole('button', { name: '新建标签', exact: true }).press('Enter')
      await expect(organizer.getByRole('checkbox', { name: tag, exact: true })).toBeChecked()
    }
    const save = organizer.getByRole('button', { name: '保存', exact: true })
    await save.scrollIntoViewIfNeeded()
    await expect(save).toBeInViewport({ ratio: 1 })
    await expect(organizer.getByText(longTag, { exact: true })).toBeInViewport({ ratio: 1 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await page.screenshot({ path: info.outputPath('organize.png') })
    await save.press('Enter')
    await expect(organizer).toBeHidden()
    await expectTag(page, firstTag, 1)
    await expectTag(page, firstTag, 0, 'unread')
  } finally {
    await app.close()
  }

  const reopened = await launch()
  try {
    const page = await reopened.firstWindow()
    await reopened.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(760, 560))
    const organizer = await openOrganizer(page)
    const tag = (name: string) => organizer.getByRole('checkbox', { name, exact: true })
    await expect(organizer.getByRole('combobox', { name: '阅读状态', exact: true })).toHaveValue('finished')
    await expect(tag(firstTag)).toBeChecked()
    await expect(tag(longTag)).toBeChecked()

    await organizer.getByRole('button', { name: `重命名标签《${firstTag}》`, exact: true }).press('Enter')
    const tagName = organizer.getByRole('textbox', { name: '标签名称', exact: true })
    await expect(tagName).toHaveValue(firstTag)
    await tagName.fill(renamedTag)
    await organizer.getByRole('button', { name: '确认改名', exact: true }).press('Enter')
    await expect(tag(renamedTag)).toBeChecked()
    await expect(tag(firstTag)).toHaveCount(0)
    await expectTag(page, renamedTag, 1)
    await expectTag(page, firstTag, 0)

    await organizer.getByRole('button', { name: `删除标签《${renamedTag}》`, exact: true }).press('Enter')
    await organizer.getByRole('button', { name: '确认删除', exact: true }).press('Enter')
    await expect(tag(renamedTag)).toHaveCount(0)
    await expectTag(page, renamedTag, 0)
    await expect(tag(longTag)).toBeChecked()
    await page.keyboard.press('Escape')
    await expect(organizer).toBeHidden()

    const filters = page.getByRole('group', { name: '书架筛选', exact: true })
    const unread = filters.getByRole('button', { name: '未读', exact: true })
    const finished = filters.getByRole('button', { name: '已读', exact: true })
    const withoutTags = filters.getByRole('button', { name: '无标签', exact: true })
    const withLongTag = filters.getByRole('button', { name: longTag, exact: true })
    const clear = filters.getByRole('button', { name: '清除条件', exact: true })
    const emptyResults = page.getByText('没有符合条件的书籍', { exact: false })

    await unread.press('Enter')
    await expect(unread).toHaveAttribute('aria-pressed', 'true')
    await expect(emptyResults).toBeVisible()
    await expect(openBook(page)).toBeHidden()
    await clear.press('Enter')
    await expect(unread).toHaveAttribute('aria-pressed', 'false')
    await expect(openBook(page)).toBeVisible()

    await finished.press('Enter')
    await withLongTag.press('Enter')
    await expect(finished).toHaveAttribute('aria-pressed', 'true')
    await expect(withLongTag).toHaveAttribute('aria-pressed', 'true')
    await expect(openBook(page)).toBeVisible()

    await withoutTags.press('Enter')
    await expect(withoutTags).toHaveAttribute('aria-pressed', 'true')
    await expect(withLongTag).toHaveAttribute('aria-pressed', 'false')
    await expect(emptyResults).toBeVisible()
    await withLongTag.press('Enter')
    await expect(withoutTags).toHaveAttribute('aria-pressed', 'false')
    await expect(withLongTag).toHaveAttribute('aria-pressed', 'true')
    await expect(openBook(page)).toBeVisible()

    const sort = filters.getByRole('combobox', { name: '排序依据', exact: true })
    await sort.selectOption('title')
    await expect(sort).toHaveValue('title')
    const ascending = filters.getByRole('button', { name: '升序', exact: true })
    const descending = filters.getByRole('button', { name: '降序', exact: true })
    if (await ascending.isVisible()) {
      await ascending.press('Enter')
      await expect(descending).toBeVisible()
    } else {
      await descending.press('Enter')
      await expect(ascending).toBeVisible()
    }
    await expect(withLongTag).toBeInViewport({ ratio: 1 })
    await expect(openBook(page)).not.toContainText('尚未开始')
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    expect(await filters.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true)
    await page.screenshot({ path: info.outputPath('filters.png') })

    await clear.press('Enter')
    await expect(finished).toHaveAttribute('aria-pressed', 'false')
    await expect(withLongTag).toHaveAttribute('aria-pressed', 'false')
    await openBook(page).press('Enter')
    await page.getByRole('button', { name: '书签', exact: true }).press('Enter')
    const bookmarks = page.getByRole('region', { name: '书签列表', exact: true })
    const bookmark = bookmarks.getByRole('button', { name: /^跳转到书签：晨雾散开后/ })
    await expect(bookmark).toBeEnabled()
    await bookmark.press('Enter')
    await expect(page.getByTestId('reader-scroll').getByText(line, { exact: true })).toBeInViewport()
  } finally {
    await reopened.close()
  }
})

test('千本元数据书架启动、组合筛选和排序基准', async ({}, info) => {
  test.setTimeout(60_000)
  const profile = info.outputPath('metadata')
  await mkdir(profile, { recursive: true })
  const launch = () => electron.launch({ executablePath, args: packaged ? [] : [root],
    env: { ...process.env, CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: profile } })
  const initial = await launch()
  try { await expect((await initial.firstWindow()).getByText('书架还是空的')).toBeVisible() }
  finally { await initial.close() }
  const db = new DatabaseSync(path.join(profile, 'congread.sqlite'))
  try {
    const now = '2026-01-01T00:00:00.000Z'
    db.exec('BEGIN')
    const tag = randomUUID()
    db.prepare('INSERT INTO tags(id,name,created_at,updated_at) VALUES(?,?,?,?)').run(tag, '游记', now, now)
    const insert = db.prepare(`INSERT INTO books (id,format,title,author,imported_title,imported_author,content_hash,
      source_encoding,original_file_name,original_path,content_length,status,imported_at)
      VALUES (?,'txt',?,?,?,?,?,'utf-8',?,?,10,?,?)`)
    const link = db.prepare('INSERT INTO book_tags(book_id,tag_id,created_at) VALUES(?,?,?)')
    for (let i = 1; i <= 1000; i++) {
      const id = randomUUID(), title = '行记' + i, author = '作者' + (i % 17)
      insert.run(id, title, author, title, author, i.toString(16).padStart(64, '0'),
        title + '.txt', path.join(profile, title + '.txt'), i % 2 ? 'unread' : 'finished', now)
      if (i % 3 === 0) link.run(id, tag, now)
    }
    db.exec('COMMIT')
  } finally { db.close() }
  const start = performance.now()
  const app = await launch()
  try {
    const page = await app.firstWindow()
    const filters = page.getByRole('group', { name: '书架筛选' })
    await expect(filters).toBeVisible({ timeout: 15000 })
    await expect(page.getByText('1000 本', { exact: true })).toBeVisible()
    // DOM visibility can precede GPU rasterization. Include the first painted
    // shelf in startup so the first filter starts on a frame the user can see.
    await expect(page.getByRole('article')).toHaveCount(36)
    await page.screenshot({ path: info.outputPath('initial-shelf.png') })
    const startupMs = Math.round(performance.now() - start)
    const samples = await page.evaluate(async () => {
      const group = document.querySelector('.shelf-filters')!
      const button = (name: string) => [...group.querySelectorAll('button')].find(item => item.textContent === name)!
      const sort = group.querySelector('select')!
      const results = []
      for (const name of ['已读', '游记', '书名', '降序', '清除条件']) {
        const before = performance.now()
        if (name === '书名') {
          sort.value = 'title'
          sort.dispatchEvent(new Event('change', { bubbles: true }))
        } else button(name).click()
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        results.push({ name, ms: Math.round(performance.now() - before),
          count: document.querySelector('.section-heading span')!.textContent,
          first: document.querySelector('.book-card h3')!.textContent })
      }
      return results
    })
    console.log(JSON.stringify({ startupMs, samples }))
    expect(samples.map(item => item.count)).toEqual(['500 / 1000 本', '166 / 1000 本', '166 / 1000 本', '166 / 1000 本', '1000 本'])
    expect(samples.slice(2, 4).map(item => item.first)).toEqual(['行记996', '行记6'])
    expect(Math.max(...samples.map(item => item.ms))).toBeLessThan(300)
    await expect(page.getByRole('article')).toHaveCount(36)
  } finally { await app.close() }
})
