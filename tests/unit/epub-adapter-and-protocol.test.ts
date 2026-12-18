// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { epubFixture } from '../fixtures/epub'
import { createEpubLocator } from '../../src/shared/locator'
import { openImportSource } from '../../src/main/services/import/source'
import {
  BookFormatAdapterRegistry,
  EPUB_ASSET_SCHEME,
  EpubBookStore,
  EpubFormatAdapter,
  formatEpubAssetUrl,
  handleEpubAssetRequest,
  parseEpubAssetUrl,
} from '../../src/main/formats'

const tempDirs: string[] = []
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function makeTempDir() {
  const dir = await mkdtemp(path.join(tmpdir(), 'congread-epub-f1907-'))
  tempDirs.push(dir)
  return dir
}

describe('F19-07 EPUB 适配器、受控资源协议与 CSP/沙箱边界', () => {
  it('EpubFormatAdapter 完成探针校验、受控导入、导航、可见搜索文档、定位解析与可注册性', async () => {
    const root = await makeTempDir()
    const userData = path.join(root, 'user-data')
    const bookId = randomUUID()
    const sourceFile = path.join(root, 'coast.epub')
    await writeFile(sourceFile, epubFixture('epub3'))

    const store = new EpubBookStore(userData)
    const adapter = new EpubFormatAdapter(store)
    const registry = new BookFormatAdapterRegistry([adapter])
    expect(registry.get('epub')).toBeDefined()

    const opened = await openImportSource(sourceFile, { allowedRoot: root, formats: ['epub'] })
    try {
      expect(await adapter.probe(opened)).toEqual({ matched: true, format: 'epub' })
      const tempDir = path.join(userData, 'books', `${bookId}.tmp`)
      await mkdir(tempDir, { recursive: true })
      const imported = await adapter.import(opened, {
        temporaryDirectory: tempDir,
        signal: new AbortController().signal,
        reportProgress: () => undefined,
      })
      expect(imported).toMatchObject({
        format: 'epub',
        title: '潮声手记',
        author: '岑舟',
        description: '两段海岸笔记。',
        sourceEncoding: null,
        initialLocator: { format: 'epub', spineIndex: 0, cfi: 'epubcfi(/6/2!/4)' },
        assets: [{ role: 'source', relativePath: 'source.epub', mimeType: 'application/epub+zip' }],
      })
      expect(imported.contentLength).toBeGreaterThan(10)

      const bookDir = path.join(userData, 'books', bookId)
      await mkdir(bookDir, { recursive: true })
      await writeFile(path.join(bookDir, 'source.epub'), await readFile(path.join(tempDir, 'source.epub')))
    } finally {
      await opened.close()
    }

    const nav = await adapter.getNavigation(bookId)
    expect(nav.map(item => [item.title, item.level, item.locator.cfi])).toEqual([
      ['渡口', 0, 'epubcfi(/6/2!/4/2[pier])'],
      ['灯塔', 1, 'epubcfi(/6/4!/4/2[lamp])'],
    ])

    const docs = []
    for await (const doc of adapter.getSearchDocuments(bookId)) docs.push(doc)
    expect(docs).toHaveLength(2)
    expect(docs[0].text).toContain('潮水在石阶上写了一行字。')
    expect(docs[1].text).toContain('灯塔先眨了眼。🌊')

    const resolved = await adapter.resolveLocator(bookId, createEpubLocator('epubcfi(/6/4!/4/2[lamp])', 1))
    expect(resolved.cfi).toBe('epubcfi(/6/4!/4/2[lamp])')

    const payload = await store.loadRenderPayload(bookId)
    expect(payload.chapters).toHaveLength(2)
    expect(payload.chapters[0].html).toContain(formatEpubAssetUrl(bookId, 'OPS/images/cover.png'))
    expect(payload.chapters[0].css).toContain('.congread-epub-content[data-spine-index="0"] p { text-indent: 2em; }')
  })

  it('probe 不只信扩展名，拒绝伪装成 .epub 的文本/PNG，并正确映射损坏、DRM、越界与炸弹包错误', async () => {
    const root = await makeTempDir()
    const store = new EpubBookStore(path.join(root, 'user-data'))
    const adapter = new EpubFormatAdapter(store)

    const fakeEpub = path.join(root, 'fake.epub')
    await writeFile(fakeEpub, 'plain text pretending to be epub')
    const fakeOpened = await openImportSource(fakeEpub, { allowedRoot: root, formats: ['epub'] })
    try {
      await expect(adapter.probe(fakeOpened)).rejects.toMatchObject({ code: 'INVALID_CONTENT' })
    } finally {
      await fakeOpened.close()
    }

    const cases: Array<[Parameters<typeof epubFixture>[0], string]> = [
      ['encrypted', 'DRM_NOT_SUPPORTED'],
      ['malformedOpf', 'INVALID_CONTENT'],
      ['truncated', 'INVALID_CONTENT'],
      ['missingChapter', 'INVALID_CONTENT'],
      ['traversal', 'PATH_NOT_ALLOWED'],
      ['compressed', 'CONTENT_TOO_LARGE'],
    ]
    for (const [sample, expectedCode] of cases) {
      const file = path.join(root, `${sample}.epub`)
      await writeFile(file, epubFixture(sample))
      const opened = await openImportSource(file, { allowedRoot: root, formats: ['epub'] })
      const tempDir = path.join(root, `tmp-${sample}`)
      await mkdir(tempDir, { recursive: true })
      try {
        await expect(adapter.import(opened, {
          temporaryDirectory: tempDir,
          signal: new AbortController().signal,
          reportProgress: () => undefined,
        })).rejects.toMatchObject({ code: expectedCode })
      } finally {
        await opened.close()
      }
    }
  })

  it('congread-epub 协议处理器仅放行当前书清单内的光栅图片，附带严格响应头并阻断越界/非图片/非法方法', async () => {
    const root = await makeTempDir()
    const userData = path.join(root, 'user-data')
    const bookId = randomUUID()
    const bookDir = path.join(userData, 'books', bookId)
    await mkdir(bookDir, { recursive: true })
    await writeFile(path.join(bookDir, 'source.epub'), epubFixture('epub3'))

    const store = new EpubBookStore(userData)
    const validUrl = formatEpubAssetUrl(bookId, 'OPS/images/cover.png')
    expect(parseEpubAssetUrl(validUrl)).toEqual({ bookId, path: 'OPS/images/cover.png' })

    const okRes = await handleEpubAssetRequest(
      { method: 'GET', url: validUrl },
      (id, manifestPath) => store.loadImageAsset(id, manifestPath),
    )
    expect(okRes.status).toBe(200)
    expect(okRes.headers.get('content-type')).toBe('image/png')
    expect(okRes.headers.get('x-content-type-options')).toBe('nosniff')
    expect(okRes.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox")
    expect((await okRes.arrayBuffer()).byteLength).toBeGreaterThan(0)

    const postRes = await handleEpubAssetRequest(
      { method: 'POST', url: validUrl },
      (id, manifestPath) => store.loadImageAsset(id, manifestPath),
    )
    expect(postRes.status).toBe(405)

    for (const badUrl of [
      `${EPUB_ASSET_SCHEME}://evil/${bookId}/OPS/images/cover.png`,
      `${EPUB_ASSET_SCHEME}://book/not-a-uuid/OPS/images/cover.png`,
      `${EPUB_ASSET_SCHEME}://book/${bookId}/META-INF/container.xml`,
      `${EPUB_ASSET_SCHEME}://book/${bookId}/mimetype`,
      `${EPUB_ASSET_SCHEME}://book/${bookId}/../outside.png`,
      `${EPUB_ASSET_SCHEME}://book/${bookId}/%2e%2e/outside.png`,
      `${EPUB_ASSET_SCHEME}://book/${bookId}/%252e%252e/outside.png`,
      `${EPUB_ASSET_SCHEME}://book/${bookId}/OPS/images/cover.png?x=1`,
      `${EPUB_ASSET_SCHEME}://book/${bookId}/OPS/images/cover.png#frag`,
    ]) {
      expect(parseEpubAssetUrl(badUrl)).toBeNull()
      const res = await handleEpubAssetRequest(
        { method: 'GET', url: badUrl },
        (id, manifestPath) => store.loadImageAsset(id, manifestPath),
      )
      expect(res.status).toBe(403)
    }

    // 清单内的非图片文件（CSS/XHTML/OPF）同样禁止经图片协议读取
    for (const nonImage of ['OPS/book.css', 'OPS/text/a.xhtml', 'OPS/book.opf']) {
      const res = await handleEpubAssetRequest(
        { method: 'GET', url: formatEpubAssetUrl(bookId, nonImage) },
        (id, manifestPath) => store.loadImageAsset(id, manifestPath),
      )
      expect(res.status).toBe(403)
    }

    // 缺失图片返回 404
    const missingId = randomUUID()
    const missingDir = path.join(userData, 'books', missingId)
    await mkdir(missingDir, { recursive: true })
    await writeFile(path.join(missingDir, 'source.epub'), epubFixture('missingImage'))
    const missingRes = await handleEpubAssetRequest(
      { method: 'GET', url: formatEpubAssetUrl(missingId, 'OPS/images/cover.png') },
      (id, manifestPath) => store.loadImageAsset(id, manifestPath),
    )
    expect(missingRes.status).toBe(404)
  })

  it('Renderer index.html 保持严格 CSP，主进程保持沙箱与受控协议注册', async () => {
    const indexHtml = await readFile(path.resolve('src/renderer/index.html'), 'utf8')
    expect(indexHtml).toContain("default-src 'self'")
    expect(indexHtml).toContain("script-src 'self'")
    expect(indexHtml).toContain("img-src 'self' data: congread-epub:")
    expect(indexHtml).toContain("object-src 'none'")
    expect(indexHtml).toContain("frame-src 'none'")
    expect(indexHtml).toContain("base-uri 'none'")
    expect(indexHtml).toContain("form-action 'none'")
    expect(indexHtml).not.toMatch(/script-src[^;]*(?:unsafe-inline|unsafe-eval|https?:)/i)
    expect(indexHtml).not.toMatch(/img-src[^;]*https?:/i)
    expect(indexHtml).not.toMatch(/font-src[^;]*https?:/i)

    const appTs = await readFile(path.resolve('src/main/app.ts'), 'utf8')
    expect(appTs).toContain('nodeIntegration: false')
    expect(appTs).toContain('contextIsolation: true')
    expect(appTs).toContain('sandbox: true')
    expect(appTs).toContain('registerSchemesAsPrivileged')
    expect(appTs).toContain('protocol.handle(EPUB_ASSET_SCHEME')
  })
})
