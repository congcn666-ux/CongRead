import { _electron as electron, expect, test, type Page, type TestInfo } from '@playwright/test'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

const root = path.resolve(__dirname, '../..')
const packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string

async function setupBooks(info: TestInfo) {
  const profile = info.outputPath('profile')
  const folder = info.outputPath('books')
  await mkdir(profile, { recursive: true })
  await mkdir(folder, { recursive: true })

  const padding = '青松翠竹间有清风徐来，山泉叮咚作响。\n\n'.repeat(40)
  const text1 = `第一章 星河启航\n\n${padding}船队穿越星河灯塔，驶向辽阔海面。\n`
  const text2 = `第一章 孤峰雪夜\n\n山腰松林间有一处避风木屋，远望灯火微明。\n`
  const file1 = path.join(folder, '星河志.txt')
  const file2 = path.join(folder, '山居记.txt')
  await writeFile(file1, text1, 'utf8')
  await writeFile(file2, text2, 'utf8')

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
  return { profile, folder, file1, file2, text1, text2, launch }
}

async function waitAllIndexed(page: Page, bookIds: readonly string[]) {
  await expect.poll(async () => {
    const statuses = await page.evaluate((ids) => Promise.all(ids.map(id =>
      window.congRead.search.status({ schemaVersion: 1, bookId: id }),
    )), [...bookIds])
    return statuses.every(res => res.ok && res.value.state === 'ready')
  }, { timeout: 20_000 }).toBe(true)
}

test('全书库搜索统一命中 7 类内容、筛选分组、按类型跳转并处理已移入回收站的失效结果', async ({}, info) => {
  const { file1, file2, text1, text2, launch } = await setupBooks(info)
  const app = await launch()
  try {
    const page = await app.firstWindow()
    await app.evaluate(({ dialog }, paths) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: paths })) as typeof dialog.showOpenDialog
    }, [file1, file2])
    await page.getByRole('button', { name: '选择电子书' }).click()
    await expect(page.getByRole('heading', { name: '星河志' })).toBeVisible({ timeout: 15_000 })
    await expect(page.getByRole('heading', { name: '山居记' })).toBeVisible({ timeout: 15_000 })

    const books = await page.evaluate(() => window.congRead.listBooks())
    if (!books.ok) throw new Error('无法读取书架')
    const book1 = books.value.find(b => b.title === '星河志')!
    const book2 = books.value.find(b => b.title === '山居记')!
    await waitAllIndexed(page, [book1.id, book2.id])

    // 为两本书补齐作者、标签、书签和笔记（共享关键词“星河”）
    const bookmarkOffset = text1.indexOf('船队穿越星河灯塔')
    const noteStart = text2.indexOf('避风木屋')
    await page.evaluate(async ({ b1, b2, bookmarkOffset, noteStart }) => {
      const meta = await window.congRead.library.metadata({
        action: 'save', bookId: b2.id, metadata: { title: '山居记', author: '星河居士', description: null },
      })
      if (!meta.ok) throw new Error('metadata failed')
      const tag = await window.congRead.library.saveTag({ id: null, name: '星河典藏' })
      if (!tag.ok) throw new Error('tag failed')
      const org = await window.congRead.library.organize({ bookId: b2.id, status: 'reading', tagIds: [tag.value.id] })
      if (!org.ok) throw new Error('organize failed')
      const bm = await window.congRead.annotations.create({
        bookId: b1.id,
        contentHash: b1.contentHash,
        kind: 'bookmark',
        start: { schemaVersion: 1, format: 'txt', offset: bookmarkOffset },
        end: null,
        quote: null,
        note: null,
      })
      if (!bm.ok) throw new Error('bookmark failed')
      const note = await window.congRead.annotations.create({
        bookId: b2.id,
        contentHash: b2.contentHash,
        kind: 'note',
        start: { schemaVersion: 1, format: 'txt', offset: noteStart },
        end: { schemaVersion: 1, format: 'txt', offset: noteStart + 4 },
        quote: '避风木屋',
        note: '此处观星河最清澈',
      })
      if (!note.ok) throw new Error('note failed')
    }, { b1: book1, b2: book2, bookmarkOffset, noteStart })

    // 等待增量搜索索引同步完成，全部 7 类字段可查
    await expect.poll(async () => {
      const res = await page.evaluate(() => window.congRead.search.query({
        schemaVersion: 1, scope: { kind: 'library' }, keyword: '星河', pageSize: 50,
      }))
      if (!res.ok || res.value.state !== 'ready') return 0
      return new Set(res.value.items.map(item => item.field)).size
    }, { timeout: 20_000 }).toBe(7)

    // 1. 打开全库搜索页，搜索“星河”，验证按书籍与按类型分组并筛选
    await page.getByRole('button', { name: '全库搜索' }).click()
    await expect(page.getByRole('heading', { name: '全书库搜索', exact: true })).toBeVisible()
    await page.getByRole('searchbox', { name: '全书库搜索关键词' }).fill('星河')
    await expect(page.getByText(/共找到 .* 条结果，分布在 2 本书籍/)).toBeVisible({ timeout: 10_000 })

    // 2. 筛选“笔记”并点击笔记命中：打开《山居记》且自动展开批注面板并高亮该条笔记
    await page.getByRole('group', { name: '按内容类型筛选' }).getByRole('button', { name: /^笔记/ }).click()
    await expect(page.getByText('此处观', { exact: false })).toBeVisible({ timeout: 10_000 })
    await page.getByRole('button', { name: /此处观星河最清澈/ }).click()

    await expect(page.getByRole('heading', { name: '山居记' })).toBeVisible({ timeout: 10_000 })
    await expect(page.getByRole('region', { name: '批注列表' })).toBeVisible()
    await expect(page.locator('.annotation-panel li[data-highlighted="true"]')).toContainText('此处观星河最清澈')

    // 3. 返回搜索结果 -> 筛选“正文”点击命中，精准跳转到长文后半段定位
    await page.getByRole('button', { name: /搜索结果/ }).click()
    await expect(page.getByRole('heading', { name: '全书库搜索' })).toBeVisible()
    await expect(page.getByRole('searchbox', { name: '全书库搜索关键词' })).toHaveValue('星河')
    await page.getByRole('group', { name: '按内容类型筛选' }).getByRole('button', { name: /^正文/ }).click()
    await page.getByRole('searchbox', { name: '全书库搜索关键词' }).fill('星河灯塔')
    await expect(page.getByRole('button', { name: /船队穿越星河灯塔/ })).toBeVisible({ timeout: 10_000 })
    await page.getByRole('button', { name: /船队穿越星河灯塔/ }).click()

    await expect(page.getByRole('heading', { name: '星河志' })).toBeVisible({ timeout: 10_000 })
    await expect(page.getByTestId('reader-scroll').getByText('船队穿越星河灯塔')).toBeVisible({ timeout: 10_000 })
    const progressValue = Number(await page.getByRole('progressbar', { name: '阅读进度' }).getAttribute('aria-valuenow'))
    expect(progressValue).toBeGreaterThan(50)

    // 4. 返回搜索结果“星河灯塔”，在点击前将《星河志》移入回收站 -> 点击过期结果提示失效并刷新
    await page.getByRole('button', { name: /搜索结果/ }).click()
    await expect(page.getByRole('heading', { name: '全书库搜索' })).toBeVisible()
    await page.getByRole('group', { name: '按内容类型筛选' }).getByRole('button', { name: /^正文/ }).click()
    await page.getByRole('searchbox', { name: '全书库搜索关键词' }).fill('星河灯塔')
    const staleHit = page.getByRole('button', { name: /船队穿越星河灯塔/ })
    await expect(staleHit).toBeVisible({ timeout: 10_000 })

    const deleted = await page.evaluate(id => window.congRead.deleteBook(id), book1.id)
    expect(deleted.ok).toBe(true)

    await staleHit.click()
    await expect(page.getByRole('alert')).toContainText('该书籍已被移入回收站或删除')
    await expect(page.getByRole('heading', { name: '未找到匹配结果' })).toBeVisible({ timeout: 10_000 })

    // 5. 快速连续输入切换关键词：仅呈现最终关键词结果，且回收站恢复后默认全库搜索立即可见
    await page.getByRole('group', { name: '按内容类型筛选' }).getByRole('button', { name: '全部类型' }).click()
    const searchInput = page.getByRole('searchbox', { name: '全书库搜索关键词' })
    await searchInput.fill('避风木屋')
    await searchInput.fill('星河居士')
    await expect(page.getByRole('button', { name: /星河居士/ })).toBeVisible({ timeout: 10_000 })
    await expect(page.getByText('避风木屋')).toHaveCount(0)

    const trashPage = await page.evaluate(() => window.congRead.library.trashPage({ cursor: null, pageSize: 20 }))
    if (!trashPage.ok) throw new Error('无法读取回收站')
    const trashed = trashPage.value.items.find(item => item.id === book1.id)!
    const restored = await page.evaluate(req => window.congRead.library.restoreBook(req), {
      bookId: trashed.id, deletedAt: trashed.deletedAt,
    })
    expect(restored.ok).toBe(true)

    await searchInput.fill('船队穿越星河灯塔')
    await expect(page.getByRole('button', { name: /船队穿越星河灯塔/ }).first()).toBeVisible({ timeout: 10_000 })
  } finally {
    await app.close()
  }
})
