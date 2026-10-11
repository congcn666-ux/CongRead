import { _electron as electron, expect, test } from '@playwright/test'
import * as files from 'node:fs/promises'
import path from 'node:path'
import { DatabaseConnection } from '../../src/main/db/connection'

const projectRoot = path.resolve(__dirname, '../..')
const packaged = process.env.CONGREAD_E2E_PACKAGED === '1'
const executablePath = packaged ? path.join(projectRoot, 'out', `CongRead-win32-${process.arch}`, 'CongRead.exe') : require('electron') as string
const fixturePath = path.join(projectRoot, 'tests', 'fixtures', '长夜样书.txt')
async function launch(userDataPath: string) {
  const app = await electron.launch({ executablePath, args: packaged ? [] : [projectRoot], env: { ...process.env,
    CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: userDataPath, CONGREAD_E2E_IMPORT_PATH: fixturePath } })
  expect(await app.evaluate(({ app }) => ({ packaged: app.isPackaged, asar: app.getAppPath().endsWith('app.asar') })))
    .toEqual({ packaged, asar: packaged })
  const page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  return { app, page }
}

test('真实应用导入后由索引线程发布独立缓存，重启后仍可用', async ({}, info) => {
  const userData = info.outputPath('user-data')
  let { app, page } = await launch(userData)
  try {
    await page.getByRole('button', { name: '选择 TXT 文件' }).click()
    await expect(page.getByRole('button', { name: '打开《长夜样书》' })).toBeVisible()
    await page.getByRole('button', { name: '打开《长夜样书》' }).click()
    const bookId = await page.evaluate(async () => {
      const result = await window.congRead.listBooks()
      if (!result.ok) throw new Error('Cannot read fixture library')
      return result.value[0].id
    })
    const manifest = path.join(userData, 'books', bookId, 'processing.pending.json')
    await expect.poll(async () => JSON.parse(await files.readFile(manifest, 'utf8')).pending).toEqual(['analyze'])
    const filename = path.join(userData, 'search-cache', `${bookId}.sqlite`)
    const identity = await files.stat(filename)
    const database = new DatabaseConnection(filename, 1000, 'DELETE').open()
    try {
      expect(database.database.prepare('SELECT content_hash FROM search_books WHERE book_id=?').get(bookId)).toBeDefined()
      expect(database.database.prepare('SELECT count(*) AS n FROM search_chunks WHERE field=?').get('body')?.n).toBeGreaterThan(0)
    } finally { database.close() }
    await app.close()
    ;({ app, page } = await launch(userData))
    await expect(page.getByRole('button', { name: '打开《长夜样书》' })).toBeVisible()
    expect((await files.stat(filename)).ino).toBe(identity.ino)
    expect(JSON.parse(await files.readFile(manifest, 'utf8')).pending).toEqual(['analyze'])
  } finally { await app.close() }
})

test('缓存目录不可用只使索引失败，窗口和书籍阅读仍正常', async ({}, info) => {
  const userData = info.outputPath('user-data')
  await files.mkdir(userData, { recursive: true })
  const blocked = path.join(userData, 'search-cache')
  await files.writeFile(blocked, 'preserve unknown file')
  const { app, page } = await launch(userData)
  try {
    await page.getByRole('button', { name: '选择 TXT 文件' }).click()
    await page.getByRole('button', { name: '打开《长夜样书》' }).click()
    await expect(page.getByTestId('reader-scroll')).toBeVisible()
    const state = await page.evaluate(() => new Promise<string>((resolve) => {
      const dispose = window.congRead.tasks.subscribe((tasks) => {
        const failed = tasks.find((task) => task.type === 'index' && task.state === 'failed')
        if (failed) { queueMicrotask(() => dispose()); resolve(failed.state) }
      })
    }))
    expect(state).toBe('failed')
    expect(await files.readFile(blocked, 'utf8')).toBe('preserve unknown file')
  } finally { await app.close() }
})
