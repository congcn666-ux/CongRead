// @vitest-environment node
import { expect, it } from 'vitest'
import { epubEntries } from '../fixtures/epub'
import { parseEpubPackage } from '../../src/main/formats/epub/package'
import { epubResourceLookup, resolveEpubReference } from '../../src/main/formats/epub/resources'

const base = 'OPS/text/a.xhtml'
const denied = expect.objectContaining({ code: 'PATH_NOT_ALLOWED' })

it('按文档位置解析同页、跨目录、UTF-8 转义和规范等价路径', () => {
  expect(resolveEpubReference(base, '#%E7%81%AF')).toEqual({ path: base, fragment: '灯' })
  expect(resolveEpubReference(base, '../images/./cover.png')).toEqual({ path: 'OPS/images/cover.png', fragment: '' })
  expect(resolveEpubReference(base, '../.././%E7%81%AF%20e%CC%81.xhtml#id')).toEqual({ path: '灯 é.xhtml', fragment: 'id' })
  expect(resolveEpubReference('', 'OPS/book.opf').path).toBe('OPS/book.opf')
})

it.each(['../../../secret', '/root', '//example.invalid/file', 'https://example.invalid/a', 'file:///tmp/book',
  'javascript:alert(1)', 'data:text/html,abc', 'C:/books', '..\\outside', 'x%5Cy', '%2Fabsolute',
  '%2e%2e/a', '.%2E/a', '%252e%252e/a', '%25252e/a', 'a%00b', 'a%3ab', 'a%3Ab/../b.xhtml',
  '%', 'x?url=remote', 'a#%0a', '\t../a', 'a//b', 'NUL.txt', 'a'.repeat(4097)])(
  '拒绝不安全引用 %#', href => expect(() => resolveEpubReference(base, href)).toThrow(denied))

it('只返回当前包中已声明的资源，不回退到磁盘或其他书籍，区分缺图和未授权', () => {
  const files = new Map(epubEntries().map(([name, body]) => [name, Buffer.from(body)]))
  const book = parseEpubPackage(files)
  const lookup = epubResourceLookup(files, book)
  expect(lookup(base, '../images/cover.png').bytes).toBe(files.get('OPS/images/cover.png'))
  expect(lookup('OPS/nav.xhtml', 'text/b.xhtml#lamp')).toMatchObject({ item: { id: 'b' }, fragment: 'lamp' })
  expect(() => lookup(base, '../../META-INF/container.xml')).toThrow(denied)
  expect(() => lookup(base, '../book.opf')).toThrow(denied)
  expect(() => lookup('alien/a.xhtml', '../OPS/book.css')).toThrow(denied)
  files.set('OPS/hidden.txt', Buffer.from('private'))
  expect(() => lookup(base, '../hidden.txt')).toThrow(denied)
  files.delete('OPS/images/cover.png')
  expect(() => lookup(base, '../images/cover.png')).toThrow(expect.objectContaining({ code: 'FILE_NOT_FOUND' }))
})

it('导航与清单都拒绝编码逃逸', () => {
  for (const name of ['OPS/nav.xhtml', 'OPS/book.opf']) {
    const files = new Map(epubEntries().map(([key, body]) => [key, Buffer.from(body)]))
    files.set(name, Buffer.from(files.get(name)!.toString().replace('text/a.xhtml', '%2e%2e/text/a.xhtml')))
    expect(() => parseEpubPackage(files)).toThrow(denied)
  }
})
