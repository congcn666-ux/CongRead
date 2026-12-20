import { createRef } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_READER_TYPOGRAPHY } from '../../src/shared/reader-typography'
import { createEpubLocator } from '../../src/shared/locator'
import type { EpubRenderPayload } from '../../src/shared/epub'
import { EpubReflowView, type EpubReflowHandle } from '../../src/renderer/features/epub/EpubReflowView'

afterEach(() => cleanup())

const BOOK_ID = '11111111-1111-4111-8111-111111111111'

function samplePayload(overrides: Partial<EpubRenderPayload> = {}): EpubRenderPayload {
  return {
    bookId: BOOK_ID,
    version: 3,
    language: 'zh-CN',
    chapters: [
      {
        spineIndex: 0,
        path: 'OPS/text/a.xhtml',
        lang: 'zh-CN',
        html: `<h1 data-epub-id="pier">渡口</h1>
          <p>潮水在石阶上写了一行字。</p>
          <img src="congread-epub://book/${BOOK_ID}/OPS/images/cover.png" data-epub-src="OPS/images/cover.png" alt="海岸" />
          <a href="#epub-ref" data-epub-spine="1" data-epub-fragment="lamp">去往灯塔</a>`,
        css: '.congread-epub-content[data-spine-index="0"] p { text-indent: 2em; }',
        visibleText: '渡口\n潮水在石阶上写了一行字。\n去往灯塔',
        textOffset: 0,
        rootCfi: 'epubcfi(/6/2!/4)',
        missingResources: [],
        blockedCount: 0,
      },
      {
        spineIndex: 1,
        path: 'OPS/text/b.xhtml',
        lang: 'zh-CN',
        html: '<h2 data-epub-id="lamp">灯塔</h2><p>暮色里，灯塔先眨了眼。🌊</p>',
        css: '',
        visibleText: '灯塔\n暮色里，灯塔先眨了眼。🌊',
        textOffset: 24,
        rootCfi: 'epubcfi(/6/4!/4)',
        missingResources: [],
        blockedCount: 0,
      },
    ],
    navigation: [],
    missingResources: [],
    blockedCount: 0,
    ...overrides,
  }
}

describe('F19-07 EpubReflowView 可重排渲染与安全纵深防御', () => {
  it('渲染净化章节、受控图片 URL、作用域 CSS，并响应排版设置与内部链接/定位跳转', () => {
    const onNavigateInternal = vi.fn()
    const onVisibleLocatorChange = vi.fn()
    const handleRef = createRef<EpubReflowHandle>()

    const { container } = render(
      <EpubReflowView
        ref={handleRef}
        payload={samplePayload()}
        typography={{ ...DEFAULT_READER_TYPOGRAPHY, fontSize: 22, lineHeight: 2, contentWidth: 680, textAlign: 'justify' }}
        onNavigateInternal={onNavigateInternal}
        onVisibleLocatorChange={onVisibleLocatorChange}
      />,
    )

    const shell = screen.getByTestId('epub-reflow-view')
    expect(shell.style.getPropertyValue('--epub-font-size')).toBe('22px')
    expect(shell.style.getPropertyValue('--epub-line-height')).toBe('2')
    expect(shell.style.getPropertyValue('--epub-content-width')).toBe('680px')
    expect(shell.style.getPropertyValue('--epub-text-align')).toBe('justify')

    expect(screen.getByText('潮水在石阶上写了一行字。')).toBeInTheDocument()
    expect(screen.getByText('暮色里，灯塔先眨了眼。🌊')).toBeInTheDocument()

    const img = screen.getByAltText('海岸') as HTMLImageElement
    expect(img.getAttribute('src')).toBe(`congread-epub://book/${BOOK_ID}/OPS/images/cover.png`)
    expect(img.getAttribute('loading')).toBe('lazy')

    const styleEl = container.querySelector('style[data-epub-scoped-css="true"]')
    expect(styleEl?.textContent).toContain('.congread-epub-content[data-spine-index="0"] p { text-indent: 2em; }')

    const link = screen.getByText('去往灯塔')
    const clickEvent = new MouseEvent('click', { bubbles: true, cancelable: true })
    link.dispatchEvent(clickEvent)
    expect(clickEvent.defaultPrevented).toBe(true)
    expect(onNavigateInternal).toHaveBeenCalledWith(1, 'lamp')

    const lampHeading = screen.getByText('灯塔')
    const scrollIntoView = vi.fn()
    lampHeading.scrollIntoView = scrollIntoView
    expect(handleRef.current?.scrollToLocator(createEpubLocator('epubcfi(/6/4!/4/2[lamp])', 1))).toBe(true)
    expect(scrollIntoView).toHaveBeenCalled()
    expect(onVisibleLocatorChange).toHaveBeenCalledWith(
      expect.objectContaining({ format: 'epub', spineIndex: 1, cfi: 'epubcfi(/6/4!/4/2[lamp])' }),
      50,
    )
  })

  it('Renderer 端第二道纵深防御过滤脚本、表单、内联事件、外部图片、外部链接与危险 CSS', () => {
    const payload = samplePayload({
      chapters: [{
        spineIndex: 0,
        path: 'OPS/text/a.xhtml',
        lang: 'zh-CN',
        html: `<p onclick="window.xss=1">安全正文</p>
          <script>window.xss=2</script>
          <iframe src="https://example.invalid"></iframe>
          <form action="https://example.invalid"><input value="bad" /></form>
          <img src="https://example.invalid/remote.png" onerror="window.xss=3" alt="远程图" />
          <a href="javascript:alert(1)">无属性链接</a>`,
        css: '@import "https://example.invalid/evil.css"; p { background: url(https://example.invalid/p); }',
        visibleText: '安全正文',
        textOffset: 0,
        rootCfi: 'epubcfi(/6/2!/4)',
        missingResources: [],
        blockedCount: 5,
      }],
    })

    const { container } = render(
      <EpubReflowView payload={payload} typography={DEFAULT_READER_TYPOGRAPHY} />,
    )

    expect(screen.getByText('安全正文')).toBeInTheDocument()
    expect(container.querySelector('script, iframe, form, input, img')).toBeNull()
    expect(container.querySelector('style[data-epub-scoped-css="true"]')).toBeNull()
    expect(container.querySelector('[onclick], [onerror]')).toBeNull()
    const strippedLink = screen.getByText('无属性链接')
    expect(strippedLink.getAttribute('href')).toBeNull()
  })

  it('清晰展示资源缺失提示与缺图占位，支持关闭提示且不阻断正文阅读', () => {
    const payload = samplePayload({
      missingResources: ['OPS/images/cover.png'],
      chapters: [{
        spineIndex: 0,
        path: 'OPS/text/a.xhtml',
        lang: 'zh-CN',
        html: '<p>正文照常显示</p><span class="epub-missing-image" data-epub-missing-src="OPS/images/cover.png">海岸</span>',
        css: '',
        visibleText: '正文照常显示',
        textOffset: 0,
        rootCfi: 'epubcfi(/6/2!/4)',
        missingResources: ['OPS/images/cover.png'],
        blockedCount: 0,
      }],
    })

    render(<EpubReflowView payload={payload} typography={DEFAULT_READER_TYPOGRAPHY} />)
    expect(screen.getByRole('status')).toHaveTextContent('本书有 1 项插图或样式资源缺失')
    expect(screen.getByRole('img', { name: '海岸' })).toBeInTheDocument()
    expect(screen.getByText('正文照常显示')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '知道了' }))
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('Q07-02 Renderer 二次防御拒绝跨书、穿越、查询串、哈希与容器路径的 congread-epub 资源，并拦截中键外跳', () => {
    const otherBookId = '22222222-2222-4222-8222-222222222222'
    const payload = samplePayload({
      chapters: [{
        spineIndex: 0,
        path: 'OPS/text/a.xhtml',
        lang: 'zh-CN',
        html: `<p>正文保留</p>
          <img src="congread-epub://book/${BOOK_ID}/OPS/images/cover.png" alt="本书合法图" />
          <img src="congread-epub://book/${otherBookId}/OPS/images/cover.png" alt="他书越权图" />
          <img src="congread-epub://book/${BOOK_ID}/../outside.png" alt="路径穿越图" />
          <img src="congread-epub://book/${BOOK_ID}/%2e%2e/outside.png" alt="编码穿越图" />
          <img src="congread-epub://book/${BOOK_ID}/OPS/images/cover.png?q=1" alt="带查询图" />
          <img src="congread-epub://book/${BOOK_ID}/OPS/images/cover.png#h" alt="带哈希图" />
          <img src="congread-epub://book/${BOOK_ID}/META-INF/container.xml" alt="容器元文件" />
          <a href="#epub-ref" data-epub-spine="1" data-epub-fragment="lamp">去往灯塔</a>`,
        css: '',
        visibleText: '正文保留',
        textOffset: 0,
        rootCfi: 'epubcfi(/6/2!/4)',
        missingResources: [],
        blockedCount: 0,
      }],
    })

    const { container } = render(
      <EpubReflowView payload={payload} typography={DEFAULT_READER_TYPOGRAPHY} />,
    )

    const images = Array.from(container.querySelectorAll('img'))
    expect(images).toHaveLength(1)
    expect(images[0]?.getAttribute('alt')).toBe('本书合法图')

    const link = screen.getByText('去往灯塔')
    const auxClick = new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 })
    link.dispatchEvent(auxClick)
    expect(auxClick.defaultPrevented).toBe(true)
  })

  it('Q22-04 scrollToLocator 对越界 CFI 路径和失配摘录返回 false 且不触发进度回调', () => {
    const onVisibleLocatorChange = vi.fn()
    const payload = samplePayload()
    const ref = createRef<EpubReflowHandle>()
    render(
      <EpubReflowView
        ref={ref}
        payload={payload}
        typography={DEFAULT_READER_TYPOGRAPHY}
        onVisibleLocatorChange={onVisibleLocatorChange}
      />,
    )

    expect(ref.current?.scrollToLocator(createEpubLocator('epubcfi(/6/2!/4/98/4)', 0))).toBe(false)
    expect(ref.current?.scrollToLocator(
      createEpubLocator('epubcfi(/6/2!/4/2)', 0, { exact: '完全不存在于本章的摘录' }),
    )).toBe(false)
    expect(onVisibleLocatorChange).not.toHaveBeenCalled()
  })
})
