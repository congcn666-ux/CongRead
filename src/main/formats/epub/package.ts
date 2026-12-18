import { ImportError } from '../../services/import/errors'
import { safeEpubPath, type EpubArchive } from './archive'
import { child, children, ensure, parseXml, textOf, type XmlElement } from './xml'

export interface EpubItem {
  id: string
  path: string
  mediaType: string
  properties: readonly string[]
}

export interface EpubNavigation {
  title: string
  level: number
  spineIndex: number
  fragment: string
}

export interface EpubPackage {
  version: 2 | 3
  packagePath: string
  title: string
  author: string | null
  description: string | null
  identifier: string
  language: string
  manifest: ReadonlyMap<string, EpubItem>
  spine: readonly EpubItem[]
  cover: EpubItem | null
  navigation: readonly EpubNavigation[]
  missing: readonly string[]
}

function tokens(value?: string) {
  return value?.trim().split(/\s+/).filter(Boolean) ?? []
}

function reference(base: string, href: string) {
  ensure(href && !href.startsWith('/') && !/[%](?:2f|5c|00)/i.test(href), 'PATH_NOT_ALLOWED')
  const parts = base.split('/').slice(0, -1)
  let decoded: string
  try { decoded = decodeURIComponent(href) } catch { throw new ImportError('INVALID_CONTENT') }
  for (const part of decoded.split('/')) {
    if (part === '.') continue
    if (part === '..') ensure(parts.pop(), 'PATH_NOT_ALLOWED')
    else parts.push(part)
  }
  const path = parts.join('/').normalize('NFC')
  ensure(safeEpubPath(path), 'PATH_NOT_ALLOWED')
  return path
}

function navigation(files: EpubArchive, item: EpubItem, spine: readonly EpubItem[], modern: boolean) {
  const root = parseXml(files.get(item.path))
  const positions = new Map<string, number>()
  spine.forEach((entry, index) => { if (!positions.has(entry.path)) positions.set(entry.path, index) })
  const result: EpubNavigation[] = []
  function visit(list: XmlElement, level: number) {
    for (const point of children(list, modern ? 'li' : 'navPoint')) {
      const label = modern ? children(point).find(el => el.name === 'a' || el.name === 'span')
        : child(child(point, 'navLabel'), 'text')
      ensure(label)
      const title = textOf(label)
      const href = modern ? label.attrs.href : child(point, 'content').attrs.src
      const start = result.length
      if (href) {
        const [resource, anchor = ''] = href.split('#', 2)
        const path = resource ? reference(item.path, resource) : item.path
        const spineIndex = positions.get(path)
        if (spineIndex !== undefined && title) {
          let fragment: string
          try { fragment = decodeURIComponent(anchor) } catch { throw new ImportError('INVALID_CONTENT') }
          result.push({ title, level, spineIndex, fragment })
        }
      }
      const nested = modern ? children(point, 'ol')[0] : point
      if (nested) visit(nested, level + 1)
      if (!href && title && result[start]) result.splice(start, 0, { ...result[start], title, level })
    }
  }
  if (modern) {
    ensure(root.name === 'html')
    const queue = [child(root, 'body')]
    for (const element of queue) {
      if (element.name === 'nav' && tokens(element.attrs['epub:type']).includes('toc')) {
        visit(child(element, 'ol'), 0)
        return result
      }
      queue.push(...children(element))
    }
    throw new ImportError('INVALID_CONTENT')
  }
  ensure(root.name === 'ncx')
  visit(child(root, 'navMap'), 0)
  return result
}

export function parseEpubPackage(files: EpubArchive): EpubPackage {
  if (files.has('META-INF/rights.xml') || files.has('META-INF/encryption.xml')) throw new ImportError('DRM_NOT_SUPPORTED')
  const container = parseXml(files.get('META-INF/container.xml'))
  ensure(container.name === 'container' && container.namespace === 'urn:oasis:names:tc:opendocument:xmlns:container')
  const selected = children(child(container, 'rootfiles'), 'rootfile')
    .find(entry => entry.attrs['media-type'] === 'application/oebps-package+xml')
  ensure(selected?.attrs['full-path'])
  const packagePath = reference('', selected.attrs['full-path'])
  const opf = parseXml(files.get(packagePath))
  ensure(opf.name === 'package' && opf.namespace === 'http://www.idpf.org/2007/opf')
  ensure(['2.0', '3.0'].includes(opf.attrs.version), 'UNSUPPORTED_FORMAT')
  const version = opf.attrs.version === '3.0' ? 3 : 2
  const metadata = child(opf, 'metadata')
  const dc = (name: string) => children(metadata, name).filter(node => node.namespace === 'http://purl.org/dc/elements/1.1/')
  const identifier = dc('identifier').find(node => node.attrs.id && node.attrs.id === opf.attrs['unique-identifier'])
  const title = dc('title').map(textOf).find(Boolean)
  const language = dc('language').map(textOf).find(Boolean)
  const author = dc('creator').map(textOf).filter(Boolean).join('、') || null
  const description = dc('description').map(textOf).find(Boolean) ?? null
  ensure(identifier && textOf(identifier) && title && language)
  ensure(title.length <= 1000 && (author?.length ?? 0) <= 1000 && (description?.length ?? 0) <= 100000, 'CONTENT_TOO_LARGE')
  const manifest = new Map<string, EpubItem>()
  const paths = new Set<string>()
  const missing: string[] = []
  for (const entry of children(child(opf, 'manifest'), 'item')) {
    const { id, href, 'media-type': mediaType } = entry.attrs
    ensure(id && href && mediaType && !manifest.has(id))
    const path = reference(packagePath, href)
    ensure(!paths.has(path))
    paths.add(path)
    if (!files.has(path)) missing.push(path)
    manifest.set(id, { id, path, mediaType, properties: tokens(entry.attrs.properties) })
  }
  const order = child(opf, 'spine')
  const spine = children(order, 'itemref').map(ref => {
    const item = manifest.get(ref.attrs.idref)
    ensure(item && files.has(item.path))
    ensure(item.mediaType === 'application/xhtml+xml', 'UNSUPPORTED_FORMAT')
    return item
  })
  ensure(spine.length)
  const list = [...manifest.values()]
  const coverId = children(metadata, 'meta').find(meta => meta.attrs.name === 'cover')?.attrs.content
  const image = list.find(item => item.properties.includes('cover-image')) ?? (coverId ? manifest.get(coverId) : undefined)
  const cover = image?.mediaType.startsWith('image/') && files.has(image.path) ? image : null
  const nav = list.find(item => item.properties.includes('nav'))
  const toc = nav ?? manifest.get(order.attrs.toc)
  ensure(toc && files.has(toc.path))
  ensure(toc.mediaType === (nav ? 'application/xhtml+xml' : 'application/x-dtbncx+xml'))
  return { version, packagePath, title, author, description, identifier: textOf(identifier), language,
    manifest, spine, cover, navigation: navigation(files, toc, spine, !!nav), missing }
}
