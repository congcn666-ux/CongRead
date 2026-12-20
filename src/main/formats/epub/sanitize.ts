import { MAX_BOOK_BYTES } from '../../../shared/models'
import { ImportError } from '../../services/import/errors'
import type { EpubArchive } from './archive'
import { DEFAULT_EPUB_CSS_SCOPE, sanitizeCssDeclarations, sanitizeEpubCss } from './css'
import type { EpubItem, EpubPackage } from './package'
import { epubResourceLookup, resolveEpubReference } from './resources'
import { children, ensure, parseXml, type XmlElement } from './xml'

export interface SanitizedElement {
  readonly tag: string
  readonly attrs: Readonly<Record<string, string>>
  readonly children: readonly SanitizedNode[]
}

export type SanitizedNode = string | SanitizedElement

export interface SanitizeChapterOptions {
  readonly scopeSelector?: string
  readonly formatResourceUrl?: (path: string, item: EpubItem) => string | null
}

export interface SanitizedChapter {
  readonly path: string
  readonly spineIndex: number
  readonly lang: string | null
  readonly nodes: readonly SanitizedNode[]
  readonly html: string
  readonly css: string
  readonly resources: readonly string[]
  readonly missingResources: readonly string[]
  readonly blockedCount: number
}

const XHTML_NS = 'http://www.w3.org/1999/xhtml'
const MAX_STYLESHEET_DEPTH = 4
const MAX_STYLESHEETS = 32
const MAX_OUTPUT_HTML_CHARS = MAX_BOOK_BYTES

const ALLOWED_TAGS = new Set([
  'div', 'section', 'article', 'aside', 'header', 'footer', 'main', 'nav', 'figure', 'figcaption',
  'blockquote', 'pre', 'hr', 'br', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'address', 'details', 'summary',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd',
  'span', 'a', 'em', 'strong', 'i', 'b', 'u', 's', 'del', 'ins', 'mark', 'small', 'sub', 'sup',
  'code', 'kbd', 'samp', 'var', 'cite', 'q', 'abbr', 'dfn', 'time', 'ruby', 'rb', 'rt', 'rp', 'rtc',
  'bdi', 'bdo', 'wbr',
  'table', 'caption', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'colgroup', 'col',
  'img',
])

const DROP_SUBTREE_TAGS = new Set([
  'script', 'noscript', 'style', 'head', 'title', 'meta', 'link', 'base',
  'form', 'input', 'button', 'select', 'textarea', 'option', 'optgroup', 'datalist',
  'fieldset', 'legend', 'label', 'output', 'keygen', 'meter', 'progress', 'dialog', 'menu', 'menuitem',
  'iframe', 'frame', 'frameset', 'noframes', 'object', 'embed', 'param', 'applet',
  'svg', 'math', 'canvas', 'audio', 'video', 'source', 'track', 'picture', 'map', 'area',
  'portal', 'template', 'slot', 'xmp', 'marquee', 'bgsound',
])

const VOID_TAGS = new Set(['br', 'hr', 'img', 'wbr', 'col'])
const ALLOWED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif'])
const SAFE_CLASS_TOKEN = /^[a-zA-Z_-][a-zA-Z0-9_-]*$/
const SAFE_ID_VALUE = /^[a-zA-Z0-9_.:-]{1,256}$/
const SAFE_LANG = /^[a-zA-Z]{2,8}(?:-[a-zA-Z0-9]{1,8})*$/
const SAFE_RESOURCE_URL = /^(?:congread-epub:\/\/[^\s"'<>]+|data:image\/(?:png|jpeg|gif|webp|avif);base64,[A-Za-z0-9+/=]+)$/
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu

function decodeCssText(bytes: Buffer) {
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
    : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8'
  return new TextDecoder(encoding, { fatal: true }).decode(bytes)
}

function cleanText(value: string) {
  return value.replace(CONTROL_CHARS, '')
}

function escapeHtmlText(value: string) {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function escapeHtmlAttr(value: string) {
  return escapeHtmlText(value).replace(/"/g, '&quot;')
}

function serializeNodes(nodes: readonly SanitizedNode[]): string {
  const parts: string[] = []
  let total = 0
  const append = (chunk: string) => {
    total += chunk.length
    if (total > MAX_OUTPUT_HTML_CHARS) throw new ImportError('CONTENT_TOO_LARGE', { limit: 'resource' })
    parts.push(chunk)
  }
  const visit = (node: SanitizedNode) => {
    if (typeof node === 'string') {
      append(escapeHtmlText(node))
      return
    }
    let open = `<${node.tag}`
    for (const [key, value] of Object.entries(node.attrs)) {
      open += ` ${key}="${escapeHtmlAttr(value)}"`
    }
    if (VOID_TAGS.has(node.tag)) {
      append(`${open} />`)
      return
    }
    append(`${open}>`)
    for (const childNode of node.children) visit(childNode)
    append(`</${node.tag}>`)
  }
  for (const node of nodes) visit(node)
  return parts.join('')
}

function positiveInt(value: string | undefined, max: number) {
  if (!value || !/^\d{1,5}$/.test(value.trim())) return null
  const parsed = Number.parseInt(value.trim(), 10)
  return parsed >= 1 && parsed <= max ? String(parsed) : null
}

function integer(value: string | undefined) {
  if (!value || !/^-?\d{1,6}$/.test(value.trim())) return null
  return String(Number.parseInt(value.trim(), 10))
}

function rawText(node: XmlElement): string {
  return node.content.map(item => typeof item === 'string' ? item : rawText(item)).join('')
}

function collectStyleElements(node: XmlElement, out: string[]) {
  if (node.namespace && node.namespace !== XHTML_NS) return
  const tag = node.name.toLowerCase()
  if (tag === 'style') {
    out.push(rawText(node))
    return
  }
  if (DROP_SUBTREE_TAGS.has(tag) && tag !== 'head') return
  for (const childEl of children(node)) collectStyleElements(childEl, out)
}

export function sanitizeEpubChapter(
  files: EpubArchive,
  book: EpubPackage,
  item: EpubItem,
  options: SanitizeChapterOptions = {},
): SanitizedChapter {
  const spineIndex = book.spine.findIndex(entry => entry.path === item.path)
  ensure(spineIndex >= 0, 'INVALID_REQUEST')
  const root = parseXml(files.get(item.path))
  ensure(root.name.toLowerCase() === 'html' && (!root.namespace || root.namespace === XHTML_NS))

  const scope = options.scopeSelector ?? DEFAULT_EPUB_CSS_SCOPE
  const lookup = epubResourceLookup(files, book)
  const declared = new Map([...book.manifest.values()].map(entry => [entry.path, entry]))
  const spinePositions = new Map<string, number>()
  book.spine.forEach((entry, index) => { if (!spinePositions.has(entry.path)) spinePositions.set(entry.path, index) })

  const resources = new Set<string>()
  const missingResources = new Set<string>()
  const visitedCss = new Set<string>()
  const cssBlocks: string[] = []
  let blockedCount = 0

  const loadCssFile = (basePath: string, href: string, depth: number) => {
    if (depth > MAX_STYLESHEET_DEPTH || visitedCss.size >= MAX_STYLESHEETS) {
      blockedCount++
      return
    }
    let resolvedPath: string
    try {
      resolvedPath = resolveEpubReference(basePath, href).path
    } catch {
      blockedCount++
      return
    }
    const target = declared.get(resolvedPath)
    if (!target || target.mediaType !== 'text/css') {
      blockedCount++
      return
    }
    if (visitedCss.has(resolvedPath)) return
    visitedCss.add(resolvedPath)
    try {
      const { bytes } = lookup(basePath, href)
      resources.add(resolvedPath)
      const sanitized = sanitizeEpubCss(decodeCssText(bytes), scope)
      blockedCount += sanitized.blockedCount
      for (const imp of sanitized.imports) loadCssFile(resolvedPath, imp, depth + 1)
      if (sanitized.css) cssBlocks.push(sanitized.css)
    } catch (error) {
      if (error instanceof ImportError && error.code === 'CONTENT_TOO_LARGE') throw error
      if (error instanceof ImportError && error.code === 'FILE_NOT_FOUND') {
        missingResources.add(resolvedPath)
      } else {
        blockedCount++
      }
    }
  }

  const head = children(root).find(el => el.name.toLowerCase() === 'head' && (!el.namespace || el.namespace === XHTML_NS))
  if (head) {
    for (const el of children(head)) {
      if (el.namespace && el.namespace !== XHTML_NS) { blockedCount++; continue }
      const tag = el.name.toLowerCase()
      const lowerAttrs: Record<string, string> = Object.create(null)
      for (const [key, value] of Object.entries(el.attrs)) lowerAttrs[key.toLowerCase()] = value
      if (tag === 'link') {
        const rel = (lowerAttrs.rel ?? '').toLowerCase().split(/\s+/)
        if (rel.includes('stylesheet') && lowerAttrs.href) {
          loadCssFile(item.path, lowerAttrs.href, 0)
        } else if (lowerAttrs.href) {
          blockedCount++
        }
      } else if (tag === 'meta' && (lowerAttrs['http-equiv'] || lowerAttrs.content?.includes('url='))) {
        blockedCount++
      } else if (tag === 'base' || tag === 'script') {
        blockedCount++
      }
    }
  }

  const inlineStyles: string[] = []
  collectStyleElements(root, inlineStyles)
  for (const text of inlineStyles) {
    const sanitized = sanitizeEpubCss(text, scope)
    blockedCount += sanitized.blockedCount
    for (const imp of sanitized.imports) loadCssFile(item.path, imp, 0)
    if (sanitized.css) cssBlocks.push(sanitized.css)
  }

  const bodies = children(root).filter(el => el.name.toLowerCase() === 'body' && (!el.namespace || el.namespace === XHTML_NS))
  ensure(bodies.length === 1)
  const body = bodies[0]

  const sanitizeAttrs = (tag: string, rawAttrs: Record<string, string>) => {
    const attrs: Record<string, string> = {}
    const normalized: Record<string, string> = Object.create(null)
    for (const [key, value] of Object.entries(rawAttrs)) {
      const lower = key.toLowerCase()
      if (lower.startsWith('on')) {
        blockedCount++
        continue
      }
      normalized[lower] = value
    }

    const rawId = (normalized.id ?? normalized['xml:id'])?.trim()
    if (rawId && SAFE_ID_VALUE.test(rawId)) attrs['data-epub-id'] = rawId

    if (normalized.class) {
      const classes = normalized.class.trim().split(/\s+/).filter(token => SAFE_CLASS_TOKEN.test(token))
      if (classes.length) attrs.class = classes.join(' ')
    }

    const rawLang = (normalized.lang ?? normalized['xml:lang'])?.trim()
    if (rawLang && SAFE_LANG.test(rawLang)) attrs.lang = rawLang

    const rawDir = normalized.dir?.trim().toLowerCase()
    if (rawDir === 'ltr' || rawDir === 'rtl' || rawDir === 'auto') attrs.dir = rawDir

    if (normalized.title) {
      const title = cleanText(normalized.title).slice(0, 1024)
      if (title) attrs.title = title
    }

    if (normalized.style) {
      const styled = sanitizeCssDeclarations(normalized.style)
      blockedCount += styled.blockedCount
      if (styled.css) attrs.style = styled.css
    }

    if (tag === 'th' || tag === 'td') {
      const colspan = positiveInt(normalized.colspan, 100)
      const rowspan = positiveInt(normalized.rowspan, 100)
      if (colspan) attrs.colspan = colspan
      if (rowspan) attrs.rowspan = rowspan
      const scopeAttr = normalized.scope?.trim().toLowerCase()
      if (scopeAttr && ['row', 'col', 'rowgroup', 'colgroup'].includes(scopeAttr)) attrs.scope = scopeAttr
    } else if (tag === 'ol') {
      const start = integer(normalized.start)
      if (start) attrs.start = start
      const listType = normalized.type?.trim()
      if (listType && ['1', 'a', 'A', 'i', 'I'].includes(listType)) attrs.type = listType
    } else if (tag === 'li') {
      const value = integer(normalized.value)
      if (value) attrs.value = value
    } else if (tag === 'col' || tag === 'colgroup') {
      const span = positiveInt(normalized.span, 100)
      if (span) attrs.span = span
    }

    return { attrs, normalized }
  }

  const sanitizeNode = (node: string | XmlElement): SanitizedNode[] => {
    if (typeof node === 'string') {
      const cleaned = cleanText(node)
      return cleaned ? [cleaned] : []
    }
    if (node.namespace && node.namespace !== XHTML_NS) {
      blockedCount++
      return []
    }
    const tag = node.name.toLowerCase()
    if (DROP_SUBTREE_TAGS.has(tag)) {
      if (tag !== 'style') blockedCount++
      return []
    }
    if (!ALLOWED_TAGS.has(tag)) {
      for (const key of Object.keys(node.attrs)) {
        if (key.toLowerCase().startsWith('on')) blockedCount++
      }
      return node.content.flatMap(sanitizeNode)
    }

    const { attrs, normalized } = sanitizeAttrs(tag, node.attrs)

    if (tag === 'img') {
      const rawSrc = normalized.src?.trim()
      if (!rawSrc) {
        blockedCount++
        return []
      }
      let resolvedPath: string
      try {
        resolvedPath = resolveEpubReference(item.path, rawSrc).path
      } catch {
        blockedCount++
        return []
      }
      const target = declared.get(resolvedPath)
      if (!target || !ALLOWED_IMAGE_TYPES.has(target.mediaType)) {
        blockedCount++
        return []
      }
      const alt = normalized.alt ? cleanText(normalized.alt).slice(0, 1024) : ''
      try {
        lookup(item.path, rawSrc)
      } catch (error) {
        if (error instanceof ImportError && error.code === 'FILE_NOT_FOUND') {
          missingResources.add(resolvedPath)
          const missingAttrs: Record<string, string> = {
            ...attrs,
            class: attrs.class ? `${attrs.class} epub-missing-image` : 'epub-missing-image',
            'data-epub-missing-src': resolvedPath,
          }
          return [{ tag: 'span', attrs: missingAttrs, children: alt ? [alt] : [] }]
        }
        blockedCount++
        return []
      }
      resources.add(resolvedPath)
      attrs['data-epub-src'] = resolvedPath
      attrs.alt = alt
      const width = positiveInt(normalized.width, 10000)
      const height = positiveInt(normalized.height, 10000)
      if (width) attrs.width = width
      if (height) attrs.height = height
      const formatted = options.formatResourceUrl?.(resolvedPath, target)
      if (formatted && SAFE_RESOURCE_URL.test(formatted)) attrs.src = formatted
      return [{ tag: 'img', attrs, children: [] }]
    }

    const sanitizedChildren = VOID_TAGS.has(tag) ? [] : node.content.flatMap(sanitizeNode)

    if (tag === 'a') {
      const rawHref = normalized.href?.trim()
      if (!rawHref) {
        return [{ tag: 'span', attrs, children: sanitizedChildren }]
      }
      try {
        const { path, fragment } = resolveEpubReference(item.path, rawHref)
        const targetSpine = spinePositions.get(path)
        if (targetSpine !== undefined) {
          attrs.href = '#epub-ref'
          attrs['data-epub-spine'] = String(targetSpine)
          if (fragment) attrs['data-epub-fragment'] = fragment
          return [{ tag: 'a', attrs, children: sanitizedChildren }]
        }
      } catch { /* Handled as blocked reference below. */ }
      blockedCount++
      return [{ tag: 'span', attrs, children: sanitizedChildren }]
    }

    return [{ tag, attrs, children: sanitizedChildren }]
  }

  const nodes = body.content.flatMap(sanitizeNode)
  const rawLang = (root.attrs['xml:lang'] ?? root.attrs.lang)?.trim()
  const lang = rawLang && SAFE_LANG.test(rawLang) ? rawLang : null

  return {
    path: item.path,
    spineIndex,
    lang,
    nodes,
    html: serializeNodes(nodes),
    css: cssBlocks.join('\n'),
    resources: [...resources],
    missingResources: [...missingResources],
    blockedCount,
  }
}
