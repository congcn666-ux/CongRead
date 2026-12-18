import { _electron as electron, expect, test, type Page, type TestInfo } from '@playwright/test'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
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
  return { source, launch }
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
