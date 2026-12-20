import { _electron as electron, expect, test } from '@playwright/test'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { epubFixture } from '../fixtures/epub'
import { pdfFixture } from '../fixtures/pdf'
import { resolveE2eLaunch } from './executable'

const BODY_SENTINEL = 'SECRET_BOOK_BODY_9F3A'
const NOTE_SENTINEL = 'SECRET_READER_NOTE_7C2E'
const QUOTE_SENTINEL = 'SECRET_BOOKMARK_QUOTE_4B8D'
const PATH_SENTINEL = 'secret-user-folder-8e1a'

test('Q07-04 异常导入、损坏文档与批注失败链路下，进程日志、控制台、界面提示与错误报告均不含正文、笔记和真实路径', async ({}, info) => {
  test.setTimeout(90_000)
  const root = info.outputPath(PATH_SENTINEL)
  const profile = path.join(root, 'profile')
  const booksDir = path.join(root, 'books')
  await mkdir(profile, { recursive: true })
  await mkdir(booksDir, { recursive: true })

  const validTxt = path.join(booksDir, 'valid-txt-secret.txt')
  const corruptTxt = path.join(booksDir, 'corrupt-secret.txt')
  const corruptEpub = path.join(booksDir, 'corrupt-secret.epub')
  const corruptPdf = path.join(booksDir, 'corrupt-secret.pdf')
  const validPdf = path.join(booksDir, 'valid-pdf-secret.pdf')

  await writeFile(validTxt, `第一章 隐私核验\n\n${BODY_SENTINEL}\n${QUOTE_SENTINEL}\n`, 'utf8')
  await writeFile(corruptTxt, Buffer.concat([Buffer.from(BODY_SENTINEL, 'utf8'), Buffer.from([0x00, 0x00, 0xff, 0xfe])]))
  await writeFile(corruptEpub, Buffer.concat([epubFixture('truncated'), Buffer.from(BODY_SENTINEL, 'utf8')]))
  await writeFile(corruptPdf, `NOT-A-PDF ${BODY_SENTINEL} corrupt-header`, 'utf8')
  await writeFile(validPdf, pdfFixture('text'), 'utf8')

  const target = resolveE2eLaunch()
  const app = await electron.launch({
    executablePath: target.executablePath,
    args: [...target.args],
    env: {
      ...process.env,
      CONGREAD_E2E_MODE: '1',
      CONGREAD_E2E_USER_DATA: profile,
    },
  })

  const stdoutChunks: string[] = []
  const stderrChunks: string[] = []
  const consoleMessages: string[] = []
  const pageErrors: string[] = []
  const ipcErrors: string[] = []

  const child = app.process()
  child.stdout?.on('data', chunk => stdoutChunks.push(String(chunk)))
  child.stderr?.on('data', chunk => stderrChunks.push(String(chunk)))

  try {
    const page = await app.firstWindow()
    page.on('console', msg => consoleMessages.push(`${msg.type()}: ${msg.text()}`))
    page.on('pageerror', err => pageErrors.push(String(err)))
    await page.getByRole('heading', { name: 'CongRead', exact: true }).waitFor()

    // 1. 批量导入混合合法与损坏样本（TXT/EPUB/PDF），导出错误码报告
    await app.evaluate(({ dialog }, paths) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: paths })) as typeof dialog.showOpenDialog
    }, [validTxt, corruptTxt, corruptEpub, corruptPdf, validPdf])

    await page.getByRole('button', { name: '选择电子书' }).click()
    const batchRegion = page.getByRole('region', { name: '批量导入' })
    await expect(batchRegion.getByText('已导入 2 本，重复 0 本，失败 3 本，取消 0 本。')).toBeVisible({ timeout: 25_000 })
    const batchText = await batchRegion.innerText()
    ipcErrors.push(batchText)

    const reportPath = path.join(root, 'batch-errors.txt')
    await app.evaluate(({ dialog }, destination) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: destination })
    }, reportPath)
    await batchRegion.getByRole('button', { name: '导出错误码' }).click()
    await expect(batchRegion.getByText('已导出错误码')).toBeVisible()
    const exportedReport = await readFile(reportPath, 'utf8')
    ipcErrors.push(exportedReport)
    await batchRegion.getByRole('button', { name: '关闭结果' }).click()

    // 2. 通过受控 IPC 触发批注/笔记校验失败与冲突失败，检查错误响应不含笔记/摘录/路径
    const booksRes = await page.evaluate(() => window.congRead.listBooks())
    expect(booksRes.ok).toBe(true)
    if (!booksRes.ok) throw new Error('listBooks failed')
    const txtBook = booksRes.value.find(b => b.title === 'valid-txt-secret')!
    const pdfBook = booksRes.value.find(b => b.title === 'valid-pdf-secret')!

    const noteFailResults = await page.evaluate(async ({ bookId, note, quote, badPath }) => {
      const results = []
      results.push(await window.congRead.annotations.create({
        bookId,
        kind: 'note',
        start: { schemaVersion: 1, format: 'txt', offset: 999_999, quote: { exact: quote } },
        end: { schemaVersion: 1, format: 'txt', offset: 999_999, quote: { exact: quote } },
        quote,
        note,
      }))
      results.push(await window.congRead.annotations.update({
        bookId,
        annotationId: '99999999-9999-4999-8999-999999999999',
        kind: 'note',
        note: `${note} ${badPath}`,
        expectedUpdatedAt: '2026-01-01T00:00:00.000Z',
      }))
      return results
    }, { bookId: txtBook.id, note: NOTE_SENTINEL, quote: QUOTE_SENTINEL, badPath: root })

    for (const res of noteFailResults) {
      expect(res.ok).toBe(false)
      ipcErrors.push(JSON.stringify(res))
    }

    // 3. 破坏已导入 PDF 内部副本并尝试打开，确认错误界面、控制台与主进程日志均脱敏
    await writeFile(
      path.join(profile, 'books', pdfBook.id, 'source.pdf'),
      `%PDF-1.7\n% ${BODY_SENTINEL}\n${NOTE_SENTINEL}\nbroken-body`,
      'utf8',
    )
    await page.getByRole('button', { name: new RegExp(`打开《${pdfBook.title}》`) }).click()
    await expect(page.getByRole('alert').first()).toBeVisible({ timeout: 15_000 })
    ipcErrors.push(...(await page.getByRole('alert').allInnerTexts()))

    const combined = [
      ...stdoutChunks,
      ...stderrChunks,
      ...consoleMessages,
      ...pageErrors,
      ...ipcErrors,
    ].join('\n')

    for (const secret of [BODY_SENTINEL, NOTE_SENTINEL, QUOTE_SENTINEL, PATH_SENTINEL, 'SQLITE_']) {
      expect(combined).not.toContain(secret)
    }
    expect(pageErrors).toEqual([])
  } finally {
    await app.close()
  }
})
