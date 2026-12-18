// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { epubEntries } from '../fixtures/epub'
import { createEpubLocator, LocatorValidationError } from '../../src/shared/locator'
import { isSearchIdentifier, isSearchLocator, isSearchText } from '../../src/shared/search'
import { formatEpubCfi, parseEpubCfi, spineRootCfi } from '../../src/main/formats/epub/cfi'
import {
  buildEpubNavigation,
  buildEpubSearchDocuments,
  indexSanitizedChapter,
  locateEpubPosition,
  locatorForChapterOffset,
  resolveEpubLocator,
} from '../../src/main/formats/epub/content'
import { parseEpubPackage } from '../../src/main/formats/epub/package'
import { sanitizeEpubChapter } from '../../src/main/formats/epub/sanitize'

function buildSample(sample: Parameters<typeof epubEntries>[0] = 'epub3') {
  const files = new Map(epubEntries(sample).map(([name, body]) => [name, Buffer.from(body)]))
  const book = parseEpubPackage(files)
  const sanitized = book.spine.map(item => sanitizeEpubChapter(files, book, item))
  const chapters = sanitized.map(indexSanitizedChapter)
  return { files, book, sanitized, chapters }
}

describe('F19-06 EPUB CFI、可见文字 SearchDocument 与层级目录', () => {
  it('往返解析与格式化 EPUB CFI，并拒绝畸形或越界 CFI', () => {
    const complex = formatEpubCfi({
      spineIndex: 2,
      spineId: 'chap-2',
      elementSteps: [2, 6],
      elementId: 'a[b]^c',
      textStep: 3,
      charOffset: 12,
    })
    expect(complex).toBe('epubcfi(/6/6[chap-2]!/4/2/6[a^[b^]^^c]/3:12)')
    expect(parseEpubCfi(complex)).toEqual({
      spineIndex: 2,
      spineId: 'chap-2',
      elementSteps: [2, 6],
      elementId: 'a[b]^c',
      textStep: 3,
      charOffset: 12,
    })
    expect(parseEpubCfi('epubcfi(/6/2)')).toEqual({
      spineIndex: 0,
      spineId: null,
      elementSteps: [],
      elementId: null,
      textStep: null,
      charOffset: null,
    })
    expect(spineRootCfi(0)).toBe('epubcfi(/6/2!/4)')

    for (const bad of [
      '',
      'epubcfi()',
      'epubcfi(/4/2!/4)',
      'epubcfi(/6/1!/4)',
      'epubcfi(/6/0!/4)',
      'epubcfi(/6/02!/4)',
      'epubcfi(/6/2!/2)',
      'epubcfi(/6/2!/4/2:3)',
      'epubcfi(/6/2!/4/1/2)',
      'epubcfi(/6/2!/4/2[])',
      'epubcfi(/6/2!/4/2[unclosed)',
      'epubcfi(/6/2!/4/2/1:-1)',
      'epubcfi(/6/2!/4/2/1:0trailing)',
      `epubcfi(/6/2!/4${'/2'.repeat(129)})`,
      `epubcfi(/6/2!/4[${'a'.repeat(4096)}])`,
    ]) {
      expect(() => parseEpubCfi(bad)).toThrow(LocatorValidationError)
    }
  })

  it('仅从净化后的可见文字生成 SearchDocument，排除脚本、表单、隐藏元素和缺失图占位', () => {
    const { chapters: hazardousChapters } = buildSample('hazardous')
    const docs = buildEpubSearchDocuments('book-1', hazardousChapters)
    expect(docs).toHaveLength(2)
    expect(docs[0].id).toBe('book-1:spine:0')
    expect(docs[0].text).toBe('渡口\n潮水在石阶上写了一行字。\n保留链接文字 越界链接')
    expect(docs[0].text).not.toMatch(/fixtureExecuted|forbidden|远程图片|海岸/)
    expect(docs[1].id).toBe('book-1:spine:1')
    expect(docs[1].text).toBe('灯塔\n暮色里，灯塔先眨了眼。🌊')

    for (const doc of docs) {
      expect(isSearchIdentifier(doc.id)).toBe(true)
      expect(isSearchIdentifier(doc.bookId)).toBe(true)
      expect(isSearchText(doc.text)).toBe(true)
      expect(isSearchLocator(doc.locator)).toBe(true)
    }

    const { chapters: missingChapters } = buildSample('missingImage')
    expect(missingChapters[0].visibleText).toBe('渡口\n潮水在石阶上写了一行字。')

    const files = new Map(epubEntries('epub3').map(([name, body]) => [name, Buffer.from(body)]))
    files.set('OPS/text/a.xhtml', Buffer.from(`<html xmlns="http://www.w3.org/1999/xhtml"><head><title>隐</title></head><body>
      <p style="display: none">隐藏段落</p>
      <p style="visibility: hidden">不可见段落</p>
      <p>前<em>中</em>后<br/>换行</p>
      <pre>  保留  缩进</pre>
    </body></html>`))
    files.set('OPS/text/b.xhtml', Buffer.from(`<html xmlns="http://www.w3.org/1999/xhtml"><head><title>图</title></head><body>
      <img src="../images/cover.png" alt="仅图片"/>
    </body></html>`))
    const book = parseEpubPackage(files)
    const indexed = book.spine.map(item => indexSanitizedChapter(sanitizeEpubChapter(files, book, item)))
    expect(indexed[0].visibleText).toBe('前中后\n换行\n  保留  缩进')
    expect(indexed[1].visibleText).toBe('')
    expect(buildEpubSearchDocuments('book-2', indexed)).toHaveLength(1)
  })

  it('为 EPUB 2 与 EPUB 3 生成带层级父子关系和精确锚点 CFI 的目录，并兼容缺锚点与空目录兜底', () => {
    for (const sample of ['epub2', 'epub3'] as const) {
      const { book, chapters } = buildSample(sample)
      const nav = buildEpubNavigation('book-nav', book, chapters)
      expect(nav).toHaveLength(2)
      expect(nav[0]).toMatchObject({
        id: 'book-nav:toc:0',
        parentId: null,
        title: '渡口',
        level: 0,
        order: 0,
        fragment: 'pier',
        locator: { format: 'epub', spineIndex: 0, cfi: 'epubcfi(/6/2!/4/2[pier])' },
      })
      expect(nav[1]).toMatchObject({
        id: 'book-nav:toc:1',
        parentId: 'book-nav:toc:0',
        title: '灯塔',
        level: 1,
        order: 1,
        fragment: 'lamp',
        locator: { format: 'epub', spineIndex: 1, cfi: 'epubcfi(/6/4!/4/2[lamp])' },
      })
      expect(locateEpubPosition(chapters, nav[1].locator)).toMatchObject({
        spineIndex: 1,
        elementId: 'lamp',
        textOffset: 0,
        matchMode: 'exact',
      })
    }

    const { book, chapters } = buildSample('epub3')
    const missingAnchorBook = {
      ...book,
      navigation: [{ title: '失配锚点', level: 0, spineIndex: 1, fragment: 'nonexistent' }],
    }
    const degraded = buildEpubNavigation('book-deg', missingAnchorBook, chapters)
    expect(degraded[0].locator.cfi).toBe('epubcfi(/6/4!/4)')

    const emptyNav = buildEpubNavigation('book-empty', { ...book, navigation: [] }, chapters)
    expect(emptyNav.map(item => item.title)).toEqual(['渡口', '灯塔'])
  })

  it('支持文本偏移到 CFI 的往返映射、Emoji 代理对安全切片、ID 恢复、TextQuote 跨章重定位和越界拒绝', () => {
    const { chapters } = buildSample('epub3')
    const target = '灯塔先眨了眼'
    const matchOffset = chapters[1].visibleText.indexOf(target)
    expect(matchOffset).toBeGreaterThan(0)

    const locator = locatorForChapterOffset(chapters[1], matchOffset, target.length)
    expect(locator.spineIndex).toBe(1)
    expect(locator.cfi).toBe('epubcfi(/6/4!/4/4/1:4)')
    expect(locator.quote?.exact).toBe(target)
    expect(isSearchLocator(locator)).toBe(true)

    const resolved = locateEpubPosition(chapters, locator)
    expect(resolved.matchMode).toBe('exact')
    expect(resolved.spineIndex).toBe(1)
    expect(resolved.textOffset).toBe(matchOffset)
    expect(resolveEpubLocator(chapters, locator)).toEqual(resolved.locator)

    // Emoji 末尾偏移与低代理中点都不会切碎代理对
    const emojiOffset = chapters[1].visibleText.indexOf('🌊')
    const midSurrogate = locatorForChapterOffset(chapters[1], emojiOffset + 1, 2)
    expect(isSearchLocator(midSurrogate)).toBe(true)
    expect(midSurrogate.quote?.exact).toBe('🌊')
    const endOfChapter = locatorForChapterOffset(chapters[1], chapters[1].visibleText.length)
    expect(isSearchLocator(endOfChapter)).toBe(true)

    // 步骤号漂移但 ID 断言有效 -> 通过 ID 恢复
    const shiftedId = createEpubLocator('epubcfi(/6/4!/4/98[lamp])', 1)
    expect(locateEpubPosition(chapters, shiftedId)).toMatchObject({
      matchMode: 'id',
      spineIndex: 1,
      elementId: 'lamp',
      locator: { cfi: 'epubcfi(/6/4!/4/2[lamp])' },
    })

    // CFI 失效时使用 TextQuote 在本章或跨章兜底重定位
    const movedQuote = createEpubLocator('epubcfi(/6/2!/4/98/1:0)', 0, {
      exact: '灯塔先眨了眼',
      prefix: '暮色里，',
      suffix: '。🌊',
    })
    expect(locateEpubPosition(chapters, movedQuote)).toMatchObject({
      matchMode: 'quote',
      spineIndex: 1,
      textOffset: matchOffset,
      locator: { spineIndex: 1, cfi: 'epubcfi(/6/4!/4/4/1:4)' },
    })

    // CFI 与 quote 均失效 -> 安全退回该章开头
    const orphaned = createEpubLocator('epubcfi(/6/4!/4/98/1:0)', 1, { exact: '不存在的句子' })
    expect(locateEpubPosition(chapters, orphaned)).toMatchObject({
      matchMode: 'chapter-fallback',
      spineIndex: 1,
      textOffset: 0,
      locator: { spineIndex: 1, cfi: 'epubcfi(/6/4!/4)' },
    })

    // spineIndex 与 CFI 不一致或越界 -> 抛出 LocatorValidationError
    expect(() => resolveEpubLocator(chapters, createEpubLocator('epubcfi(/6/4!/4)', 0))).toThrow(LocatorValidationError)
    expect(() => resolveEpubLocator(chapters, createEpubLocator('epubcfi(/6/8!/4)', 3))).toThrow(LocatorValidationError)
  })

  it('精确处理多级目录父子栈、unwrap 相邻文本合并和空白折叠原始偏移映射', () => {
    const files = new Map(epubEntries('epub3').map(([name, body]) => [name, Buffer.from(body)]))
    files.set('OPS/text/a.xhtml', Buffer.from(`<html xmlns="http://www.w3.org/1999/xhtml"><head><title>层次</title></head><body>
      <h1 id="v1">卷一</h1>
      <p id="p1">   第一句\n   第二句   </p>
      <p>潮水<font>在</font>石阶上</p>
    </body></html>`))
    files.set('OPS/nav.xhtml', Buffer.from(`<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
      <head><title>目录</title></head><body><nav epub:type="toc"><ol>
        <li><a href="text/a.xhtml#v1">卷一</a><ol>
          <li><a href="text/a.xhtml#p1">第一章</a><ol>
            <li><a href="text/b.xhtml#lamp">第一节</a></li>
          </ol></li>
        </ol></li>
        <li><a href="text/b.xhtml">卷二</a></li>
      </ol></nav></body></html>`))
    const book = parseEpubPackage(files)
    const chapters = book.spine.map(item => indexSanitizedChapter(sanitizeEpubChapter(files, book, item)))

    const nav = buildEpubNavigation('book-tree', book, chapters)
    expect(nav.map(item => [item.id, item.parentId, item.level])).toEqual([
      ['book-tree:toc:0', null, 0],
      ['book-tree:toc:1', 'book-tree:toc:0', 1],
      ['book-tree:toc:2', 'book-tree:toc:1', 2],
      ['book-tree:toc:3', null, 0],
    ])

    // 验证空白折叠原始字符偏移：原始为 "   第一句\n   第二句   "，"第二句" 在原始串中的偏移为 10
    const secondSentence = chapters[0].visibleText.indexOf('第二句')
    const collapsedLoc = locatorForChapterOffset(chapters[0], secondSentence, 3)
    expect(collapsedLoc.cfi).toBe('epubcfi(/6/2!/4/4[p1]/1:10)')
    expect(locateEpubPosition(chapters, collapsedLoc)).toMatchObject({
      matchMode: 'exact',
      textOffset: secondSentence,
    })

    // 验证 unwrap 后连续文本节点合并为单个奇数文本步 /1
    const stoneOffset = chapters[0].visibleText.indexOf('石阶')
    const mergedLoc = locatorForChapterOffset(chapters[0], stoneOffset, 2)
    expect(mergedLoc.cfi).toBe('epubcfi(/6/2!/4/6/1:3)')
    expect(locateEpubPosition(chapters, mergedLoc)).toMatchObject({
      matchMode: 'exact',
      textOffset: stoneOffset,
    })
  })
})
