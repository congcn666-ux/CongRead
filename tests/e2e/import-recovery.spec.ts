import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { spawn } from 'node:child_process'
import { lstat, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Book } from '../../src/shared/models'

const projectRoot = path.resolve(__dirname, '../..')
const executablePath = require('electron') as unknown as string
const fixture = path.join(projectRoot, 'tests', 'fixtures', '长夜样书.txt')
function environment(userDataPath: string) {
  return { ...process.env, CONGREAD_E2E_MODE: '1', CONGREAD_E2E_USER_DATA: userDataPath, CONGREAD_E2E_IMPORT_PATH: fixture }
}
async function launch(userData: string): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await electron.launch({ executablePath, args: [projectRoot], env: environment(userData) })
  const page = await app.firstWindow(); await page.waitForLoadState('domcontentloaded')
  return { app, page }
}
async function seedPending(userData: string) {
  const { app, page } = await launch(userData)
  try {
    await page.getByRole('button', { name: '选择电子书' }).click()
    await expect(page.getByRole('heading', { name: '长夜样书' })).toBeVisible()
  } finally { await app.close() }
  const database = new DatabaseSync(path.join(userData, 'congread.sqlite'), { readOnly: true })
  let book: Book
  try {
    const row = database.prepare(`SELECT id, title, original_file_name AS originalFileName, original_path AS originalPath,
      source_encoding AS sourceEncoding, content_hash AS contentHash, content_length AS contentLength,
      imported_at AS importedAt, last_read_at AS lastReadAt FROM books`).get() as Omit<Book, 'progress'>
    book = { ...row, progress: { anchorOffset: 0, percentage: 0, updatedAt: null } }
  } finally { database.close() }
  const directory = path.join(userData, 'books', book.id), temporary = `${directory}.tmp`
  await rename(directory, temporary)
  const stats = await lstat(temporary)
  await writeFile(path.join(temporary, 'import.owner.json'), JSON.stringify({ schemaVersion: 1, id: book.id,
    backend: 'sqlite', dev: String(stats.dev), ino: String(stats.ino) }))
  await writeFile(path.join(temporary, 'import.pending.json'), JSON.stringify({ schemaVersion: 1, book }))
  return { book, directory, temporary }
}

test('真实启动先恢复已提交的临时副本，再开放书架，后续重启仍可读', async ({}, testInfo) => {
  const userData = testInfo.outputPath('recovery-data'), { directory, temporary } = await seedPending(userData)
  let { app, page } = await launch(userData)
  try {
    await expect(page.getByRole('heading', { name: '长夜样书' })).toBeVisible()
    await expect(lstat(temporary)).rejects.toMatchObject({ code: 'ENOENT' })
    // Post-import background work updates processing.pending.json via a brief .tmp sibling.
    await expect.poll(async () => (await readdir(directory)).sort())
      .toEqual(['content.txt', 'processing.pending.json', 'source.bin'])
    await page.getByRole('button', { name: '打开《长夜样书》' }).click()
    await expect(page.getByTestId('reader-scroll')).toContainText('第一章')
  } finally { await app.close() }
  ;({ app, page } = await launch(userData))
  try { await expect(page.getByRole('heading', { name: '长夜样书' })).toBeVisible() } finally { await app.close() }
})

test('损坏的待恢复正文阻止窗口与 IPC 开放，保留记录和副本，修复后可重试', async ({}, testInfo) => {
  const userData = testInfo.outputPath('recovery-retry'), { directory, temporary } = await seedPending(userData)
  const contentPath = path.join(temporary, 'content.txt'), original = await readFile(contentPath)
  await writeFile(contentPath, '损坏正文与私密内容')
  const output = await new Promise<string>((resolve, reject) => {
    const child = spawn(executablePath, [projectRoot], { env: environment(userData), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let log = ''
    const timer = setTimeout(() => { child.kill(); reject(new Error('Recovery failure did not stop startup')) }, 10_000)
    child.stdout.on('data', (chunk: Buffer) => { log = (log + chunk.toString()).slice(-65536) })
    child.stderr.on('data', (chunk: Buffer) => { log = (log + chunk.toString()).slice(-65536) })
    child.once('error', (error) => { clearTimeout(timer); reject(error) })
    child.once('close', (code) => { clearTimeout(timer); if (code === 0) resolve(log); else reject(new Error(`Startup exited ${code}: ${log}`)) })
  })
  expect(output).toContain('"stage":"import_recovery"')
  expect(output).not.toContain('"stage":"ipc_registration"')
  expect(output).not.toContain('损坏正文与私密内容')
  expect(await readFile(contentPath, 'utf8')).toBe('损坏正文与私密内容')
  await expect(lstat(directory)).rejects.toMatchObject({ code: 'ENOENT' })
  await writeFile(contentPath, original)
  const { app, page } = await launch(userData)
  try {
    await expect(page.getByRole('heading', { name: '长夜样书' })).toBeVisible()
    await page.getByRole('button', { name: '打开《长夜样书》' }).click()
    await expect(page.getByTestId('reader-scroll')).toContainText('第一章')
  } finally { await app.close() }
})
