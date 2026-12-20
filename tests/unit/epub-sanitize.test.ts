// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { epubEntries } from '../fixtures/epub'
import { parseEpubPackage } from '../../src/main/formats/epub/package'
import { DEFAULT_EPUB_CSS_SCOPE, sanitizeCssDeclarations, sanitizeEpubCss } from '../../src/main/formats/epub/css'
import { sanitizeEpubChapter } from '../../src/main/formats/epub/sanitize'

function loadSample(sample: Parameters<typeof epubEntries>[0] = 'epub3') {
  const files = new Map(epubEntries(sample).map(([name, body]) => [name, Buffer.from(body)]))
  const book = parseEpubPackage(files)
  return { files, book }
}

function withChapterA(body: string, head = '<link rel="stylesheet" type="text/css" href="../book.css"/>', css?: string) {
  const files = new Map(epubEntries('epub3').map(([name, content]) => [name, Buffer.from(content)]))
  files.set('OPS/text/a.xhtml', Buffer.from(
    `<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="zh-CN"><head><title>测试</title>${head}</head><body>${body}</body></html>`,
  ))
  if (css !== undefined) files.set('OPS/book.css', Buffer.from(css))
  const book = parseEpubPackage(files)
  return { files, book, chapter: book.spine[0] }
}

describe('F19-05 EPUB HTML/CSS 安全净化', () => {
  it('净化 hazardous 样本：保留正文、包内图与安全排版，彻底移除脚本、表单、事件与远程资源', () => {
    const { files, book } = loadSample('hazardous')
    const result = sanitizeEpubChapter(files, book, book.spine[0], {
      formatResourceUrl: path => `congread-epub://book-1/${path}`,
    })

    expect(result.lang).toBe('zh-CN')
    expect(result.html).toContain('渡口')
    expect(result.html).toContain('潮水在石阶上写了一行字。')
    expect(result.html).toContain('保留链接文字')
    expect(result.html).toContain('越界链接')
    expect(result.html).toContain('data-epub-id="pier"')
    expect(result.html).toContain('data-epub-src="OPS/images/cover.png"')
    expect(result.html).toContain('src="congread-epub://book-1/OPS/images/cover.png"')

    expect(result.html).not.toMatch(/<script|<form|<input|onclick|onerror|javascript:|example\.invalid|outside\.html|fixtureExecuted/i)
    expect(result.html).not.toContain('远程图片')
    expect(result.css).toBe(`${DEFAULT_EPUB_CSS_SCOPE} p { text-indent: 2em; }`)
    expect(result.css).not.toMatch(/@import|@font-face|url\(|example\.invalid/i)
    expect(result.resources).toEqual(['OPS/book.css', 'OPS/images/cover.png'])
    expect(result.missingResources).toEqual([])
    expect(result.blockedCount).toBeGreaterThanOrEqual(8)
  })

  it('拦截高危嵌套标签、异命名空间元素、事件属性和危险协议链接，同时保留合法正文与内部跳转', () => {
    const { files, book, chapter } = withChapterA(`
      <h1 id="root" xml:lang="zh-CN" onclick="alert(1)">正文标题</h1>
      <SCRIPT>alert('upper')</SCRIPT>
      <noscript><img src="https://example.invalid/ns.png"/></noscript>
      <iframe src="https://example.invalid" srcdoc="&lt;script&gt;alert(1)&lt;/script&gt;"></iframe>
      <object data="https://example.invalid/x.swf"><param name="a" value="1"/></object>
      <embed src="https://example.invalid/x.swf"/>
      <svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>evil()</script><text>svg-text</text></svg>
      <math xmlns="http://www.w3.org/1998/Math/MathML"><mtext>math-text</mtext></math>
      <form action="https://example.invalid/post"><label>名</label><input value="x"/><button>提交</button><textarea>秘密</textarea></form>
      <dialog open="open">假弹窗</dialog>
      <a href="&#106;&#97;&#118;&#97;&#115;&#99;&#114;&#105;&#112;&#116;&#58;alert(1)">实体协议文字</a>
      <a href="JaVaScRiPt:alert(1)">混合大小写协议</a>
      <a href="vbscript:msgbox(1)">VBS文字</a>
      <a href="data:text/html,abc">DATA文字</a>
      <a href="file:///C:/Windows/win.ini">本地文件文字</a>
      <a href="https://example.invalid/out">外链文字</a>
      <a href="%2e%2e/%2e%2e/escape.xhtml">编码逃逸文字</a>
      <a href="b.xhtml#lamp">前往灯塔</a>
      <a href="#root">回到标题</a>
      <a xml:id="anchor2"></a>
      <center onmouseover="alert(1)"><em>保留包裹文字</em></center>
      <p><![CDATA[<script>literal</script> & "quote"]]></p>
    `)

    const result = sanitizeEpubChapter(files, book, chapter)
    expect(result.html).toContain('data-epub-id="root"')
    expect(result.html).not.toMatch(/\sid="/)
    expect(result.html).toContain('data-epub-id="anchor2"')
    expect(result.html).toContain('实体协议文字')
    expect(result.html).toContain('混合大小写协议')
    expect(result.html).toContain('VBS文字')
    expect(result.html).toContain('DATA文字')
    expect(result.html).toContain('本地文件文字')
    expect(result.html).toContain('外链文字')
    expect(result.html).toContain('编码逃逸文字')
    expect(result.html).toContain('<em>保留包裹文字</em>')
    expect(result.html).toContain('&lt;script&gt;literal&lt;/script&gt; &amp; "quote"')

    expect(result.html).toContain('<a href="#epub-ref" data-epub-spine="1" data-epub-fragment="lamp">前往灯塔</a>')
    expect(result.html).toContain('<a href="#epub-ref" data-epub-spine="0" data-epub-fragment="root">回到标题</a>')

    expect(result.html).not.toMatch(/<script|<noscript|<iframe|<object|<embed|<svg|<math|<form|<input|<button|<textarea|<dialog/i)
    expect(result.html).not.toMatch(/onclick|onload|onmouseover|javascript:|vbscript:|data:text|file:\/\/|example\.invalid|svg-text|math-text|假弹窗|秘密|upper/i)
  })

  it('校验图片资源边界：拒绝 data/远程/越界/SVG 图片及不安全回调 URL，优雅标记缺失包内图片', () => {
    const missing = loadSample('missingImage')
    const missingResult = sanitizeEpubChapter(missing.files, missing.book, missing.book.spine[0])
    expect(missingResult.missingResources).toEqual(['OPS/images/cover.png'])
    expect(missingResult.html).toContain('data-epub-missing-src="OPS/images/cover.png"')
    expect(missingResult.html).toContain('海岸')
    expect(missingResult.html).not.toContain('<img')

    const files = new Map(epubEntries('epub3').map(([name, body]) => [name, Buffer.from(body)]))
    const opf = files.get('OPS/book.opf')!.toString().replace(
      '<item id="style"',
      '<item id="vec" href="images/x.svg" media-type="image/svg+xml"/><item id="style"',
    )
    files.set('OPS/book.opf', Buffer.from(opf))
    files.set('OPS/images/x.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'))
    files.set('OPS/text/a.xhtml', Buffer.from(`<html xmlns="http://www.w3.org/1999/xhtml"><head><title>图</title></head><body>
      <img src="data:image/png;base64,AAAA" alt="内联图"/>
      <img src="../images/x.svg" alt="矢量图"/>
      <img src="../../META-INF/container.xml" alt="容器"/>
      <img src="../images/cover.png" alt="合法图" width="120" height="80" onload="evil()"/>
    </body></html>`))
    const book = parseEpubPackage(files)

    const result = sanitizeEpubChapter(files, book, book.spine[0], {
      formatResourceUrl: () => 'https://example.invalid/bypass.png',
    })
    expect(result.resources).toEqual(['OPS/images/cover.png'])
    expect(result.html).toContain('<img data-epub-src="OPS/images/cover.png" alt="合法图" width="120" height="80" />')
    expect(result.html).not.toMatch(/内联图|矢量图|容器|example\.invalid|onload|\ssrc="/i)
  })

  it('净化 head 危险标签、内联 style 与包内 CSS @import（含循环与超深保护）', () => {
    const files = new Map(epubEntries('epub3').map(([name, body]) => [name, Buffer.from(body)]))
    const opf = files.get('OPS/book.opf')!.toString().replace(
      '<item id="style" href="book.css" media-type="text/css"/>',
      '<item id="style" href="book.css" media-type="text/css"/><item id="sub" href="sub.css" media-type="text/css"/>',
    )
    files.set('OPS/book.opf', Buffer.from(opf))
    files.set('OPS/book.css', Buffer.from('@import "sub.css"; @import "https://example.invalid/bad.css"; p { text-indent: 2em; }'))
    files.set('OPS/sub.css', Buffer.from('@import "book.css"; h1 { font-weight: bold; }'))
    files.set('OPS/text/a.xhtml', Buffer.from(`<html xmlns="http://www.w3.org/1999/xhtml">
      <head>
        <title>样式</title>
        <base href="https://example.invalid/"/>
        <meta http-equiv="refresh" content="0;url=https://example.invalid/"/>
        <link rel="stylesheet" href="https://example.invalid/remote.css"/>
        <link rel="stylesheet" href="../../../outside.css"/>
        <link rel="stylesheet" href="../book.css"/>
        <style>em { color: #333; background: url(https://example.invalid/t.png); }</style>
      </head>
      <body>
        <p style="margin-top: 1em; position: fixed; z-index: 999; background: url(https://example.invalid/x)">文本</p>
      </body>
    </html>`))
    const book = parseEpubPackage(files)
    const result = sanitizeEpubChapter(files, book, book.spine[0])

    expect(result.resources).toEqual(['OPS/book.css', 'OPS/sub.css'])
    expect(result.css).toContain(`${DEFAULT_EPUB_CSS_SCOPE} h1 { font-weight: bold; }`)
    expect(result.css).toContain(`${DEFAULT_EPUB_CSS_SCOPE} p { text-indent: 2em; }`)
    expect(result.css).toContain(`${DEFAULT_EPUB_CSS_SCOPE} em { color: #333; }`)
    expect(result.css).not.toMatch(/@import|url\(|example\.invalid/i)
    expect(result.html).toContain('<p style="margin-top: 1em">文本</p>')
    expect(result.html).not.toMatch(/position|z-index|example\.invalid|<style|<base|<meta|<link/i)
  })

  it('CSS 词法净化阻断反斜杠转义、注释拆分、危险函数、标签逃逸、!important 和选择器外渗', () => {
    const hostile = `
      @\\69mport "https://example.invalid/hex.css";
      @i\\mport url(//example.invalid/esc.css);
      @font-face { font-family: "Evil"; src: url("https://example.invalid/f.woff2"); }
      body { position: fixed; z-index: 99999; color: #222 !important; }
      #pier { font-weight: 700; width: 2\\65m; }
      p {
        background: \\75\\72\\6c("https://example.invalid/a.png");
        background-image: u/*split*/rl(https://example.invalid/b.png);
        list-style: image-set(url("https://example.invalid/c.png") 1x);
        width: expression(alert(1));
        behavior: url(xss.htc);
        -moz-binding: url("https://example.invalid/xbl.xml#x");
        content: "</style><script>alert(1)</script>";
        color: var(--app-secret);
        user-select: none;
        line-height: 1.8 !important;
        margin: calc(1em + 4px) 0;
        font-family: "Noto Serif SC", 宋体, serif;
      }
      a[href^="https://"] { color: red; }
      a:visited { color: purple; }
      p::before { color: blue; }
      @media screen and (min-width: 600px) {
        p:nth-child(2n+1) { background: rgb(245, 245, 240); }
      }
    `
    const result = sanitizeEpubCss(hostile)
    expect(result.imports).toEqual(['https://example.invalid/hex.css', '//example.invalid/esc.css'])
    expect(result.css).toContain(`${DEFAULT_EPUB_CSS_SCOPE} { color: #222; }`)
    expect(result.css).toContain(`${DEFAULT_EPUB_CSS_SCOPE} [data-epub-id="pier"] { font-weight: 700; width: 2em; }`)
    expect(result.css).toContain('line-height: 1.8')
    expect(result.css).toContain('margin: calc(1em + 4px) 0')
    expect(result.css).toContain('font-family: "Noto Serif SC", 宋体, serif')
    expect(result.css).toContain('@media screen and (min-width: 600px) { .congread-epub-content p:nth-child(2n+1) { background: rgb(245, 245, 240); } }')

    expect(result.css).not.toMatch(/@import|@font-face|url\(|image-set|expression|behavior|-moz-binding|var\(|!important|<\/style|<script|position|z-index|user-select|visited|::before|href|example\.invalid/i)

    const inline = sanitizeCssDeclarations('color: #111 !important; background: url(https://example.invalid/p); text-align: center')
    expect(inline.css).toBe('color: #111; text-align: center')
    expect(inline.blockedCount).toBe(1)
  })

  it('拒绝超长 CSS 防止内存与解析耗尽', () => {
    expect(() => sanitizeEpubCss('p{color:red}'.repeat(200_000))).toThrow(expect.objectContaining({ code: 'CONTENT_TOO_LARGE' }))
  })

  it('Q07-02 阻断 body/html 兄弟选择器逃出章节作用域，保留章节内部合法组合选择器', () => {
    const css = `
      body ~ section { display: none; }
      body + section { display: none; }
      html ~ div { display: none; }
      body.chapter ~ section { display: none; }
      body[lang="zh"] + div { display: none; }
      body > p + p { margin-top: 1em; }
      body.chapter p ~ span { color: #333; }
    `
    const result = sanitizeEpubCss(css, '.congread-epub-content[data-spine-index="0"]')
    expect(result.css).not.toMatch(/display:\s*none/i)
    expect(result.css).not.toMatch(/\[data-spine-index="0"\][^ {]*\s*[+~]/i)
    expect(result.css).toContain('.congread-epub-content[data-spine-index="0"] > p + p { margin-top: 1em; }')
    expect(result.css).toContain('.congread-epub-content[data-spine-index="0"].chapter p ~ span { color: #333; }')
  })
})
