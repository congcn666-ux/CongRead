import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { epubEntries } from '../fixtures/epub'
import { fixtureZip } from '../fixtures/epub/zip'
import { pdfFixture } from '../fixtures/pdf'
import { resolveE2eLaunch } from './executable'

const NETWORK_URL_PATTERN = /^(?:https?|wss?):/i

async function launchOfflineApp(profile: string): Promise<{
  app: ElectronApplication
  page: Page
  rendererRequests: string[]
  rendererSockets: string[]
  collectMainRequests: () => Promise<{ webRequests: string[]; mainFetches: string[]; spellCheckerEnabled: boolean }>
}> {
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
  const page = await app.firstWindow()
  const rendererRequests: string[] = []
  const rendererSockets: string[] = []
  page.on('request', req => {
    const url = req.url()
    if (NETWORK_URL_PATTERN.test(url)) rendererRequests.push(url)
  })
  page.on('websocket', ws => {
    rendererSockets.push(ws.url())
  })

  await app.evaluate(({ session }) => {
    const bag = globalThis as {
      __q07WebRequests?: string[]
      __q07MainFetches?: string[]
    }
    bag.__q07WebRequests = []
    bag.__q07MainFetches = []
    session.defaultSession.webRequest.onBeforeRequest(
      { urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
      (details, callback) => {
        bag.__q07WebRequests!.push(details.url)
        callback({ cancel: true })
      },
    )
    globalThis.fetch = (async (input: string | URL | Request) => {
      const targetUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      bag.__q07MainFetches!.push(targetUrl)
      throw new TypeError('offline in Q07-03 test')
    }) as typeof globalThis.fetch
  })

  await page.getByRole('heading', { name: 'CongRead', exact: true }).waitFor()

  return {
    app,
    page,
    rendererRequests,
    rendererSockets,
    collectMainRequests: () => app.evaluate(({ session }) => {
      const bag = globalThis as {
        __q07WebRequests?: string[]
        __q07MainFetches?: string[]
      }
      return {
        webRequests: [...(bag.__q07WebRequests ?? [])],
        mainFetches: [...(bag.__q07MainFetches ?? [])],
        spellCheckerEnabled: session.defaultSession.isSpellCheckerEnabled(),
      }
    }),
  }
}

function buildHazardousOfflineEpub(title: string) {
  const entries = epubEntries('hazardous').map(([name, content]) => (
    name === 'OPS/book.opf'
      ? [name, String(content).replace('<dc:title>潮声手记</dc:title>', `<dc:title>${title}</dc:title>`)] as const
      : [name, content] as const
  ))
  return fixtureZip(entries)
}

test('Q07-03 断网运行 TXT、EPUB、PDF 完整阅读、搜索、书签与冷重启，零外部网络请求', async ({}, info) => {
  test.setTimeout(90_000)
  const profile = info.outputPath('profile')
  const booksDir = info.outputPath('books')
  await mkdir(profile, { recursive: true })
  await mkdir(booksDir, { recursive: true })

  const txtPath = path.join(booksDir, 'offline-txt.txt')
  const epubPath = path.join(booksDir, 'offline-hazardous.epub')
  const pdfPath = path.join(booksDir, 'offline-outline.pdf')
  await writeFile(
    txtPath,
    '第一章 雾港\n\n离线潮水在石阶上缓慢退去。\n\n第二章 孤灯\n\n远处的离线灯塔按节拍闪烁，无需联网。\n',
    'utf8',
  )
  await writeFile(epubPath, buildHazardousOfflineEpub('离线危险样书'))
  await writeFile(pdfPath, pdfFixture('outline'), 'utf8')

  const first = await launchOfflineApp(profile)
  try {
    const { app, page } = first
    const initialUrl = page.url()

    await app.evaluate(({ dialog }, paths) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: paths })) as typeof dialog.showOpenDialog
    }, [txtPath, epubPath, pdfPath])

    await page.getByRole('button', { name: '选择电子书' }).click()
    await expect(page.getByText('已导入 3 本，重复 0 本，失败 0 本，取消 0 本。')).toBeVisible({ timeout: 25_000 })
    await page.getByRole('button', { name: '关闭结果' }).click()

    // 1. TXT 阅读、搜索输入与书签
    await page.getByRole('button', { name: '打开《offline-txt》' }).click()
    await expect(page.getByTestId('reader-scroll')).toContainText('离线潮水在石阶上缓慢退去。')
    await page.getByRole('button', { name: '搜索', exact: true }).click()
    const txtSearch = page.getByRole('region', { name: '书内搜索' }).getByLabel('搜索正文')
    await txtSearch.fill('离线灯塔')
    await txtSearch.press('Enter')
    await expect(page.getByRole('region', { name: '书内搜索' })).toContainText('孤灯')
    await page.getByRole('button', { name: '关闭搜索' }).click()
    await page.getByRole('button', { name: '添加书签' }).click()
    await page.getByRole('button', { name: '书架', exact: true }).click()

    // 2. EPUB 危险样书阅读、防外跳弹窗与书签
    await page.getByRole('button', { name: '打开《离线危险样书》' }).click()
    const epubView = page.getByTestId('epub-reflow-view')
    await expect(epubView).toContainText('潮水在石阶上写了一行字。')
    const popupOpened = await page.evaluate(() => window.open('https://example.invalid/popup') !== null)
    expect(popupOpened).toBe(false)
    expect(app.windows()).toHaveLength(1)
    expect(page.url()).toBe(initialUrl)
    await page.getByRole('button', { name: '添加书签' }).click()
    await page.getByRole('button', { name: '书架', exact: true }).click()

    // 3. PDF 阅读、目录跳页、搜索与书签
    await page.getByRole('button', { name: '打开《offline-outline》' }).click()
    const indicator = page.getByTestId('pdf-page-indicator')
    await expect(indicator).toHaveText('第 1 / 3 页')
    await expect(page.getByLabel('第 1 页', { exact: true })).toHaveAttribute('data-render-status', 'rendered')
    await page.getByRole('button', { name: '目录', exact: true }).click()
    await page.getByRole('region', { name: '目录' }).getByRole('button', { name: /Return/ }).click()
    await expect(indicator).toHaveText('第 3 / 3 页')
    await page.getByRole('button', { name: '关闭目录' }).click()
    await page.getByRole('button', { name: '添加书签' }).click()
    await page.getByRole('button', { name: '书架', exact: true }).click()

    // 4. 全库搜索输入 + 书籍信息多行输入框打字（验证禁用拼写检查后不触发远程字典请求）
    await page.getByRole('button', { name: '书籍信息《offline-txt》' }).click()
    const dialog = page.getByRole('dialog')
    const descBox = dialog.locator('textarea')
    await descBox.fill('offline note typing verification without dictionary fetch')
    await dialog.getByRole('button', { name: '取消', exact: true }).click()

    await page.getByRole('button', { name: '全库搜索' }).click()
    const libInput = page.getByRole('searchbox')
    await libInput.fill('潮水')
    await libInput.press('Enter')
    await expect(page.getByRole('button', { name: /潮水/ }).first()).toBeVisible({ timeout: 15_000 })
    await page.getByRole('button', { name: /返回书架/ }).click()

    const firstAudit = await first.collectMainRequests()
    expect(firstAudit.spellCheckerEnabled).toBe(false)
    expect(firstAudit.webRequests).toEqual([])
    expect(firstAudit.mainFetches).toEqual([])
    expect(first.rendererRequests).toEqual([])
    expect(first.rendererSockets).toEqual([])
  } finally {
    await first.app.close()
  }

  // 5. 冷重启后再次离线验证书架和三格式可继续打开且零外联
  const second = await launchOfflineApp(profile)
  try {
    const { page } = second
    await expect(page.getByRole('button', { name: '打开《offline-txt》' })).toBeVisible()
    await expect(page.getByRole('button', { name: '打开《离线危险样书》' })).toBeVisible()
    await expect(page.getByRole('button', { name: '打开《offline-outline》' })).toBeVisible()
    await page.getByRole('button', { name: '打开《offline-outline》' }).click()
    await expect(page.getByTestId('pdf-page-indicator')).toHaveText('第 3 / 3 页')

    const secondAudit = await second.collectMainRequests()
    expect(secondAudit.spellCheckerEnabled).toBe(false)
    expect(secondAudit.webRequests).toEqual([])
    expect(secondAudit.mainFetches).toEqual([])
    expect(second.rendererRequests).toEqual([])
    expect(second.rendererSockets).toEqual([])
  } finally {
    await second.app.close()
  }
})
