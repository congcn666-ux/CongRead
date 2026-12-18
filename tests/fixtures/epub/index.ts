import { fixtureZip, type FixtureEntry } from './zip'

// All text and packaging are authored for CongRead. No external books, keys or live hosts.
export const epubCases = {
  epub2: 'readable',
  epub3: 'readable',
  noCover: 'readable',
  missingImage: 'missing-resource',
  missingChapter: 'damaged',
  malformedOpf: 'damaged',
  truncated: 'damaged',
  encrypted: 'drm',
  hazardous: 'sanitize',
  traversal: 'unsafe-path',
  compressed: 'unsafe-size',
} as const
export type EpubCase = keyof typeof epubCases

const uid = 'urn:uuid:2ab85e45-ee40-44fd-ae39-9684d37974ad'
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const cover = () => Buffer.from(png, 'base64')
const hazards = `<script>window.fixtureExecuted = true</script>
  <form action="https://example.invalid/submit"><input name="forbidden" /></form>
  <a href="javascript:void(0)" onclick="return false">保留链接文字</a>
  <img src="https://example.invalid/remote.png" onerror="void(0)" alt="远程图片" />
  <a href="../../../outside.html">越界链接</a>`

function html(title: string, body: string, head = '') {
  return `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="zh-CN">
    <head><title>${title}</title>${head}</head><body>${body}</body></html>`
}

const nav = html('目录', `<nav epub:type="toc"><ol><li><a href="text/a.xhtml#pier">渡口</a>
  <ol><li><a href="text/b.xhtml#lamp">灯塔</a></li></ol></li></ol></nav>`)
const ncx = `<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head><meta name="dtb:uid" content="${uid}"/><meta name="dtb:depth" content="2"/>
  <meta name="dtb:totalPageCount" content="0"/><meta name="dtb:maxPageNumber" content="0"/></head>
  <docTitle><text>潮声手记</text></docTitle><navMap>
  <navPoint id="pier" playOrder="1"><navLabel><text>渡口</text></navLabel><content src="text/a.xhtml#pier"/>
  <navPoint id="lamp" playOrder="2"><navLabel><text>灯塔</text></navLabel><content src="text/b.xhtml#lamp"/>
  </navPoint></navPoint></navMap></ncx>`

export function epubEntries(sample: EpubCase = 'epub3'): FixtureEntry[] {
  const modern = sample !== 'epub2'
  const hasCover = sample !== 'noCover'
  const dangerous = sample === 'hazardous'
  const opf = `<package xmlns="http://www.idpf.org/2007/opf" version="${modern ? '3.0' : '2.0'}" unique-identifier="uid">
    <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
      <dc:identifier id="uid">${uid}</dc:identifier><dc:title>潮声手记</dc:title>
      <dc:language>zh-CN</dc:language><dc:creator>岑舟</dc:creator><dc:description>两段海岸笔记。</dc:description>
      ${modern ? '<meta property="dcterms:modified">2026-01-01T00:00:00Z</meta>' : '<meta name="cover" content="art"/>'}
    </metadata><manifest>
      <item id="b" href="text/b.xhtml" media-type="application/xhtml+xml"/>
      <item id="a" href="text/a.xhtml" media-type="application/xhtml+xml"${dangerous ? ' properties="scripted remote-resources"' : ''}/>
      <item id="style" href="book.css" media-type="text/css"/>
      ${hasCover ? '<item id="art" href="images/cover.png" media-type="image/png"' + (modern ? ' properties="cover-image"' : '') + '/>' : ''}
      ${modern ? '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>' :
        '<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>'}
    </manifest><spine${modern ? '' : ' toc="ncx"'}><itemref idref="a"/><itemref idref="b"/></spine></package>`
  const entries: FixtureEntry[] = [
    ['mimetype', 'application/epub+zip'],
    ['META-INF/container.xml', `<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
      <rootfiles><rootfile full-path="OPS/book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`],
    ['OPS/book.opf', sample === 'malformedOpf' ? opf.slice(0, -10) : opf],
    modern ? ['OPS/nav.xhtml', nav] : ['OPS/toc.ncx', ncx],
    ['OPS/book.css', (dangerous ? '@import "https://example.invalid/style"; @font-face{font-family:x;src:url(//example.invalid/font)} p{background:url(https://example.invalid/p)}' : '') + 'p { text-indent: 2em; }'],
    ['OPS/text/a.xhtml', html('渡口', `<h1 id="pier">渡口</h1><p>潮水在石阶上写了一行字。</p>
      ${hasCover ? '<img src="../images/cover.png" alt="海岸"/>' : ''}${dangerous ? hazards : ''}`,
    '<link rel="stylesheet" type="text/css" href="../book.css"/>')],
  ]
  if (sample !== 'missingChapter') entries.push(['OPS/text/b.xhtml', html('灯塔', '<h2 id="lamp">灯塔</h2><p>暮色里，灯塔先眨了眼。🌊</p>')])
  if (hasCover && sample !== 'missingImage') entries.push(['OPS/images/cover.png', cover()])
  if (sample === 'encrypted') entries.push(['META-INF/encryption.xml', `<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
    <EncryptedData xmlns="http://www.w3.org/2001/04/xmlenc#"><EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes256-cbc"/>
    <CipherData><CipherReference URI="OPS/text/a.xhtml"/></CipherData></EncryptedData></encryption>`])
  if (sample === 'traversal') entries.push(['../outside.txt', '不应落盘'])
  if (sample === 'compressed') entries.push(['OPS/repeated.txt', Buffer.alloc(256 * 1024, 65)])
  return entries
}

export function epubFixture(sample: EpubCase = 'epub3') {
  const bytes = fixtureZip(epubEntries(sample))
  return sample === 'truncated' ? bytes.subarray(0, -22) : bytes
}
