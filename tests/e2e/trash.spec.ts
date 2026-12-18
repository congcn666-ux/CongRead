import { _electron as electron, expect, test, type Page, type TestInfo } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { TaskSnapshot } from '../../src/shared/domain'

const root = path.resolve(__dirname, '../..')
const packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(root, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string

const text = '第一章 山谷晨雾\n\n小径通向山谷。\n\n第二章 林间归途\n\n晚风拂过松枝。\n'
const queries = [{ field: 'body', keyword: '小径通向山谷' }, { field: 'chapter', keyword: '山谷晨雾' }] as const

async function fixture(info: TestInfo) {
  const profile = info.outputPath('profile'), source = info.outputPath('林间.txt')
  await mkdir(profile, { recursive: true })
  await writeFile(source, text)
  const launch = () => electron.launch({ executablePath, args: packaged ? [] : [root],
    env: { ...process.env, CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: profile, CONGREAD_E2E_IMPORT_PATH: source } })
  return { profile, source, launch }
}

async function trackTasks(page: Page) {
  await page.waitForLoadState('domcontentloaded')
  const tasks = await page.evaluateHandle(() => {
    const seen = new Map<string, TaskSnapshot>()
    window.congRead.tasks.subscribe(snapshots => {
      for (const task of snapshots) seen.set(task.id, task)
    })
    return seen
  })
  return {
    failures: () => tasks.evaluate(seen => [...seen.values()].filter(task => task.state === 'failed')),
    pending: () => tasks.evaluate(seen => [...seen.values()].filter(task => task.finishedAt === null)),
  }
}

async function expectRestoredSearch(page: Page) {
  const books = await page.evaluate(() => window.congRead.listBooks())
  if (!books.ok || !books.value[0]) throw new Error('书架未返回已恢复的样书。')
  const bookId = books.value[0].id
  await expect.poll(() => page.evaluate(({ bookId, queries }) => Promise.all(queries.map(({ field, keyword }) =>
    window.congRead.search.query({ schemaVersion: 1, scope: { kind: 'book', bookId }, keyword, filters: { fields: [field] } }),
  )), { bookId, queries }), { timeout: 15_000 }).toMatchObject(queries.map(({ field, keyword }) => ({
    ok: true, value: { state: 'ready', total: 1, items: [{ bookId, field, snippet: { text: expect.stringContaining(keyword) } }] },
  })))
}

test('导入后立即用键盘删除并撤销，恢复正文与章节标题搜索', async ({}, info) => {
  const { source, launch } = await fixture(info)
  const app = await launch()
  try {
    const page = await app.firstWindow()
    const tasks = await trackTasks(page)
    page.on('dialog', dialog => dialog.accept())
    await page.getByRole('button', { name: '选择 TXT 文件' }).press('Enter')
    const remove = page.getByRole('button', { name: '删除《林间》' })
    const undo = page.getByRole('button', { name: '撤销删除' })
    await remove.press('Enter')
    await expect(undo).toBeFocused()
    await undo.press('Enter')
    await expect(remove).toBeEnabled()
    await expectRestoredSearch(page)
    await expect.poll(tasks.pending).toEqual([])
    expect(await tasks.failures()).toEqual([])
    expect(await readFile(source, 'utf8')).toBe(text)
  } finally { await app.close() }
})

test('导入后立即删除，重启从回收站恢复正文与章节标题搜索', async ({}, info) => {
  const { source, launch } = await fixture(info)
  let app = await launch()
  try {
    const page = await app.firstWindow()
    const tasks = await trackTasks(page)
    page.on('dialog', dialog => dialog.accept())
    await page.getByRole('button', { name: '选择 TXT 文件' }).press('Enter')
    await page.getByRole('button', { name: '删除《林间》' }).press('Enter')
    await expect(page.getByRole('button', { name: '撤销删除' })).toBeVisible()
    await expect.poll(tasks.pending).toEqual([])
    expect(await tasks.failures()).toEqual([])
  } finally { await app.close() }
  app = await launch()
  try {
    const page = await app.firstWindow()
    const tasks = await trackTasks(page)
    const trash = page.getByRole('button', { name: '回收站', exact: true })
    await trash.press('Enter')
    const restore = page.getByRole('button', { name: '恢复《林间》' })
    await expect(restore).toBeVisible()
    await page.screenshot({ path: info.outputPath('trash.png') })
    await restore.press('Enter')
    await expect(restore).toHaveCount(0)
    await page.getByRole('button', { name: '返回书架' }).press('Enter')
    await expect(trash).toBeFocused()
    await expect(page.getByRole('button', { name: '打开《林间》' })).toBeVisible()
    await expectRestoredSearch(page)
    await expect.poll(tasks.pending).toEqual([])
    expect(await tasks.failures()).toEqual([])
    expect(await readFile(source, 'utf8')).toBe(text)
  } finally { await app.close() }
})

test('回收站彻底删除需二次确认并提示不删原文件，确认后清除内部数据且跨重启保留原文件', async ({}, info) => {
  const { profile, source, launch } = await fixture(info)
  let app = await launch()
  try {
    const page = await app.firstWindow()
    const tasks = await trackTasks(page)
    page.on('dialog', dialog => dialog.accept())
    await page.getByRole('button', { name: '选择 TXT 文件' }).press('Enter')
    const remove = page.getByRole('button', { name: '删除《林间》' })
    await expect(remove).toBeVisible()
    await expectRestoredSearch(page)
    await remove.press('Enter')
    await expect(page.getByRole('button', { name: '撤销删除' })).toBeVisible()

    const trash = page.getByRole('button', { name: '回收站', exact: true })
    await trash.press('Enter')
    const purge = page.getByRole('button', { name: '彻底删除《林间》' })
    await expect(purge).toBeVisible()
    await purge.press('Enter')

    const confirmDialog = page.getByRole('dialog')
    await expect(confirmDialog).toBeVisible()
    await expect(confirmDialog).toContainText('彻底删除《林间》？')
    await expect(confirmDialog).toContainText('不会删除你的原始文件')
    await page.screenshot({ path: info.outputPath('trash-confirm.png') })
    await page.keyboard.press('Escape')
    await expect(confirmDialog).toBeHidden()
    await expect(purge).toBeFocused()
    await expect(purge).toBeVisible()

    await purge.press('Enter')
    await expect(confirmDialog).toBeVisible()
    await confirmDialog.getByRole('button', { name: '确认彻底删除' }).press('Enter')
    await expect(page.getByText('回收站为空')).toBeVisible()
    await expect(page.getByRole('main').getByRole('status')).toContainText('你的原始文件不受影响')
    await expect.poll(tasks.pending).toEqual([])
    expect(await tasks.failures()).toEqual([])
  } finally { await app.close() }

  expect(await readdir(path.join(profile, 'books'))).toEqual([])
  expect(await readdir(path.join(profile, 'search-cache'))).toEqual([])
  expect(await readdir(path.join(profile, 'trash-purge'))).toEqual([])
  expect(await readFile(source, 'utf8')).toBe(text)

  app = await launch()
  try {
    const page = await app.firstWindow()
    await expect(page.getByRole('button', { name: '打开《林间》' })).toHaveCount(0)
    await page.getByRole('button', { name: '回收站', exact: true }).press('Enter')
    await expect(page.getByText('回收站为空')).toBeVisible()
    expect(await readFile(source, 'utf8')).toBe(text)
  } finally { await app.close() }
})

test('清空回收站经二次确认后作为可观察任务清除全部回收站书籍并保留用户原文件', async ({}, info) => {
  const profile = info.outputPath('profile')
  await mkdir(profile, { recursive: true })
  const firstSource = info.outputPath('青松.txt')
  const secondSource = info.outputPath('寒梅.txt')
  await writeFile(firstSource, '第一章 青松\n\n青松立于崖畔。', 'utf8')
  await writeFile(secondSource, '第一章 寒梅\n\n寒梅傲雪而开。', 'utf8')
  const launch = () => electron.launch({
    executablePath,
    args: packaged ? [] : [root],
    env: { ...process.env, CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: profile, CONGREAD_E2E_IMPORT_PATH: '' },
  })

  const app = await launch()
  try {
    const page = await app.firstWindow()
    const tasks = await trackTasks(page)
    await app.evaluate(({ dialog }, paths) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: paths })) as typeof dialog.showOpenDialog
    }, [firstSource, secondSource])
    page.on('dialog', dialog => dialog.accept())

    await page.getByRole('button', { name: '选择 TXT 文件' }).press('Enter')
    await expect(page.getByRole('button', { name: '删除《青松》' })).toBeVisible()
    await expect(page.getByRole('button', { name: '删除《寒梅》' })).toBeVisible()

    await page.getByRole('button', { name: '删除《青松》' }).press('Enter')
    await expect(page.getByRole('button', { name: '删除《青松》' })).toHaveCount(0)
    await page.getByRole('button', { name: '删除《寒梅》' }).press('Enter')
    await expect(page.getByRole('button', { name: '删除《寒梅》' })).toHaveCount(0)

    await page.getByRole('button', { name: '回收站', exact: true }).press('Enter')
    const emptyButton = page.getByRole('button', { name: '清空回收站' })
    await expect(emptyButton).toBeVisible()
    await emptyButton.press('Enter')

    const confirmDialog = page.getByRole('dialog')
    await expect(confirmDialog).toBeVisible()
    await expect(confirmDialog).toContainText('清空回收站？')
    await expect(confirmDialog).toContainText('不会删除你的原始文件')
    await confirmDialog.getByRole('button', { name: '确认清空回收站' }).press('Enter')

    await expect(page.getByText('清空回收站结果：成功 2 本，失败 0 本')).toBeVisible()
    await expect(page.getByText('回收站为空')).toBeVisible()
    await expect(page.getByText('清空回收站').first()).toBeVisible()
    await expect.poll(tasks.pending).toEqual([])
    expect(await tasks.failures()).toEqual([])
  } finally { await app.close() }

  expect(await readdir(path.join(profile, 'books'))).toEqual([])
  expect(await readdir(path.join(profile, 'trash-purge'))).toEqual([])
  expect(await readFile(firstSource, 'utf8')).toBe('第一章 青松\n\n青松立于崖畔。')
  expect(await readFile(secondSource, 'utf8')).toBe('第一章 寒梅\n\n寒梅傲雪而开。')
})

test('崩溃遗留的临时垃圾目录在冷重启时自动还原未提交书籍并清理已提交残留', async ({}, info) => {
  const { profile, source, launch } = await fixture(info)
  let bookId = ''
  let deletedAt = ''
  let app = await launch()
  try {
    const page = await app.firstWindow()
    const tasks = await trackTasks(page)
    page.on('dialog', dialog => dialog.accept())
    await page.getByRole('button', { name: '选择 TXT 文件' }).press('Enter')
    await expect(page.getByRole('button', { name: '删除《林间》' })).toBeVisible()
    await expectRestoredSearch(page)
    await page.getByRole('button', { name: '删除《林间》' }).press('Enter')
    await expect(page.getByRole('button', { name: '撤销删除' })).toBeVisible()
    const trash = await page.evaluate(() => window.congRead.library.trashPage({ cursor: null, pageSize: 10 }))
    if (!trash.ok || !trash.value.items[0]) throw new Error('Expected soft-deleted book in trash')
    bookId = trash.value.items[0].id
    deletedAt = trash.value.items[0].deletedAt
    await expect.poll(tasks.pending).toEqual([])
    expect(await tasks.failures()).toEqual([])
  } finally { await app.close() }

  // 构造两类遗留临时垃圾目录：1) 未提交删库（数据库行仍在）的书籍；2) 已提交删库（数据库行已不在）的孤立暂存目录
  const trashRoot = path.join(profile, 'trash-purge')
  const uncommittedStaging = path.join(trashRoot, `${bookId}.${randomUUID()}.purging`)
  const committedBookId = randomUUID()
  const committedStaging = path.join(trashRoot, `${committedBookId}.${randomUUID()}.purging`)
  await mkdir(uncommittedStaging, { recursive: true })
  await mkdir(committedStaging, { recursive: true })
  await writeFile(path.join(uncommittedStaging, 'manifest.json'), JSON.stringify({
    schemaVersion: 1, bookId, deletedAt, coverFiles: [],
  }), 'utf8')
  await rename(path.join(profile, 'books', bookId), path.join(uncommittedStaging, 'book'))
  await writeFile(path.join(committedStaging, 'manifest.json'), JSON.stringify({
    schemaVersion: 1, bookId: committedBookId, deletedAt, coverFiles: [],
  }), 'utf8')
  await writeFile(path.join(committedStaging, 'search-cache.sqlite'), Buffer.from('stale'))

  app = await launch()
  try {
    const page = await app.firstWindow()
    const tasks = await trackTasks(page)
    expect(await readdir(trashRoot)).toEqual([])
    await page.getByRole('button', { name: '回收站', exact: true }).press('Enter')
    const restore = page.getByRole('button', { name: '恢复《林间》' })
    await expect(restore).toBeVisible()
    await restore.press('Enter')
    await expect(restore).toHaveCount(0)
    await page.getByRole('button', { name: '返回书架' }).press('Enter')
    await expect(page.getByRole('button', { name: '打开《林间》' })).toBeVisible()
    await expectRestoredSearch(page)
    await expect.poll(tasks.pending).toEqual([])
    expect(await tasks.failures()).toEqual([])
    expect(await readFile(source, 'utf8')).toBe(text)
  } finally { await app.close() }
})
