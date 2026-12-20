import { SaxesParser } from 'saxes'
import { ImportError, type ImportErrorCode } from '../../services/import/errors'

export interface XmlElement {
  name: string
  namespace: string
  attrs: Record<string, string>
  content: (string | XmlElement)[]
}

export function ensure(value: unknown, code: ImportErrorCode = 'INVALID_CONTENT', limit?: 'resource'): asserts value {
  if (!value) throw new ImportError(code, limit ? { limit } : undefined)
}

export function children(node: XmlElement, name?: string) {
  return node.content.filter((item): item is XmlElement =>
    typeof item !== 'string' && (!name || item.name === name))
}

export function child(node: XmlElement, name: string) {
  const matches = children(node, name)
  ensure(matches.length === 1)
  return matches[0]
}

export function textOf(node: XmlElement): string {
  return node.content.map(item => typeof item === 'string' ? item : textOf(item)).join('').replace(/\s+/gu, ' ').trim()
}

/** No DOM, filesystem or network resolution. Saxes never fetches an external DTD. */
export function parseXml(bytes: Buffer | undefined, maxBytes = 4 * 1024 * 1024): XmlElement {
  ensure(bytes?.length)
  ensure(bytes.length <= maxBytes, 'CONTENT_TOO_LARGE', 'resource')
  const parser = new SaxesParser({ xmlns: true })
  const stack: XmlElement[] = []
  let root: XmlElement | undefined
  let nodes = 0
  parser.on('doctype', value => ensure(!value.includes('[')))
  parser.on('opentag', tag => {
    ensure(++nodes <= 50000 && stack.length < 96 && Object.keys(tag.attributes).length <= 128, 'CONTENT_TOO_LARGE', 'resource')
    const attrs: Record<string, string> = Object.create(null)
    for (const attr of Object.values(tag.attributes)) {
      if (!attr.prefix) attrs[attr.local] = attr.value
      else if (attr.uri === 'http://www.idpf.org/2007/ops') attrs['epub:' + attr.local] = attr.value
      else if (attr.uri === 'http://www.w3.org/XML/1998/namespace') attrs['xml:' + attr.local] = attr.value
    }
    const node: XmlElement = { name: tag.local, namespace: tag.uri, attrs, content: [] }
    if (stack.length) stack.at(-1)!.content.push(node)
    else root = node
    stack.push(node)
  })
  parser.on('closetag', () => { stack.pop() })
  const append = (value: string) => { stack.at(-1)?.content.push(value) }
  parser.on('text', append)
  parser.on('cdata', append)
  try {
    const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
      : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8'
    parser.write(new TextDecoder(encoding, { fatal: true }).decode(bytes)).close()
  } catch (error) {
    if (error instanceof ImportError) throw error
    throw new ImportError('INVALID_CONTENT')
  }
  ensure(root)
  return root
}
