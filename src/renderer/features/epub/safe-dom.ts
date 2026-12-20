import { isEpubAssetUrl } from '../../../shared/epub'

const RENDER_ALLOWED_TAGS = new Set([
  'div', 'section', 'article', 'aside', 'header', 'footer', 'main', 'nav', 'figure', 'figcaption',
  'blockquote', 'pre', 'hr', 'br', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'address', 'details', 'summary',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd',
  'span', 'a', 'em', 'strong', 'i', 'b', 'u', 's', 'del', 'ins', 'mark', 'small', 'sub', 'sup',
  'code', 'kbd', 'samp', 'var', 'cite', 'q', 'abbr', 'dfn', 'time', 'ruby', 'rb', 'rt', 'rp', 'rtc',
  'bdi', 'bdo', 'wbr',
  'table', 'caption', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'colgroup', 'col',
  'img',
])

const RENDER_ALLOWED_ATTRS = new Set([
  'class', 'lang', 'dir', 'title', 'style', 'alt', 'width', 'height',
  'colspan', 'rowspan', 'scope', 'start', 'type', 'value', 'span',
  'data-epub-id', 'data-epub-src', 'data-epub-missing-src', 'data-epub-spine', 'data-epub-fragment',
])

const UNSAFE_STYLE_FRAGMENT = /url\s*\(|@import|expression\s*\(|javascript:|https?:|\/\//i

/**
 * Renderer-side defense-in-depth: parses already-sanitized EPUB HTML inside an inert DOMParser
 * document and copies only allowlisted nodes and bounded asset URLs into a DocumentFragment.
 */
export function buildSafeEpubFragment(html: string, targetDocument: Document, expectedBookId?: string): DocumentFragment {
  const parser = new DOMParser()
  const inert = parser.parseFromString(html, 'text/html')
  const fragment = targetDocument.createDocumentFragment()

  const cloneNode = (source: Node): Node | null => {
    if (source.nodeType === Node.TEXT_NODE) {
      return targetDocument.createTextNode(source.textContent ?? '')
    }
    if (source.nodeType !== Node.ELEMENT_NODE) return null
    const element = source as Element
    const tag = element.tagName.toLowerCase()
    if (!RENDER_ALLOWED_TAGS.has(tag)) return null

    const clean = targetDocument.createElement(tag)
    for (const attr of Array.from(element.attributes)) {
      const name = attr.name.toLowerCase()
      if (name.startsWith('on')) continue
      if (tag === 'img' && name === 'src') {
        if (isEpubAssetUrl(attr.value, expectedBookId)) {
          clean.setAttribute('src', attr.value)
          clean.setAttribute('loading', 'lazy')
          clean.setAttribute('decoding', 'async')
        }
        continue
      }
      if (tag === 'a' && name === 'href') {
        if (attr.value === '#epub-ref' && element.hasAttribute('data-epub-spine')) {
          clean.setAttribute('href', '#epub-ref')
        }
        continue
      }
      if (!RENDER_ALLOWED_ATTRS.has(name)) continue
      if (name === 'style' && UNSAFE_STYLE_FRAGMENT.test(attr.value)) continue
      clean.setAttribute(name, attr.value)
    }

    if (tag === 'img' && !clean.hasAttribute('src')) {
      return null
    }

    for (const child of Array.from(element.childNodes)) {
      const clonedChild = cloneNode(child)
      if (clonedChild) clean.appendChild(clonedChild)
    }
    return clean
  }

  for (const child of Array.from(inert.body.childNodes)) {
    const cloned = cloneNode(child)
    if (cloned) fragment.appendChild(cloned)
  }
  return fragment
}
