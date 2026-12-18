import { crc32, inflateRawSync } from 'node:zlib'
import { expect, it } from 'vitest'
import { epubCases, epubEntries, epubFixture, type EpubCase } from '../fixtures/epub'

function inspect(bytes: Buffer) {
  const end = bytes.length - 22
  if (bytes.readUInt32LE(end) !== 0x06054b50) throw new Error('缺少 ZIP 尾记录')
  let cursor = bytes.readUInt32LE(end + 16)
  const files = new Map<string, Buffer>()
  for (let i = 0; i < bytes.readUInt16LE(end + 10); i++) {
    expect(bytes.readUInt32LE(cursor)).toBe(0x02014b50)
    const offset = bytes.readUInt32LE(cursor + 42)
    const length = bytes.readUInt16LE(cursor + 28)
    const name = bytes.toString('utf8', cursor + 46, cursor + 46 + length)
    expect(bytes.readUInt32LE(offset)).toBe(0x04034b50)
    expect(bytes.toString('utf8', offset + 30, offset + 30 + length)).toBe(name)
    const start = offset + 30 + length
    const data = bytes.subarray(start, start + bytes.readUInt32LE(cursor + 20))
    const raw = bytes.readUInt16LE(cursor + 10) === 8 ? inflateRawSync(data) : data
    expect(raw.length).toBe(bytes.readUInt32LE(cursor + 24))
    expect(crc32(raw)).toBe(bytes.readUInt32LE(cursor + 16))
    files.set(name, raw)
    cursor += 46 + length
  }
  expect(cursor).toBe(end)
  return files
}

it.each(Object.keys(epubCases) as EpubCase[])('自建 %s 样本字节稳定、ZIP 结构与预设一致', sample => {
  const bytes = epubFixture(sample)
  expect(bytes.equals(epubFixture(sample))).toBe(true)
  expect(bytes.readUInt16LE(8)).toBe(0)
  expect(bytes.readUInt16LE(28)).toBe(0)
  expect(bytes.toString('ascii', 30, 58)).toBe('mimetypeapplication/epub+zip')
  if (sample === 'truncated') return expect(() => inspect(bytes)).toThrow('尾记录')
  const files = inspect(bytes)
  expect(files.size).toBe(epubEntries(sample).length)
  for (const [name, data] of epubEntries(sample)) expect(files.get(name)?.equals(Buffer.from(data))).toBe(true)
  const xml = (name: string) => new DOMParser().parseFromString(files.get(name)!.toString(), 'application/xml')
  expect(xml('META-INF/container.xml').querySelector('rootfile')?.getAttribute('full-path')).toBe('OPS/book.opf')
  const opf = xml('OPS/book.opf')
  if (sample === 'malformedOpf') {
    expect(opf.querySelector('parsererror')).not.toBeNull()
    return
  }
  expect(opf.documentElement.getAttribute('version')).toBe(sample === 'epub2' ? '2.0' : '3.0')
  expect([...opf.querySelectorAll('spine itemref')].map(item => item.getAttribute('idref'))).toEqual(['a', 'b'])
  if (sample === 'epub2') expect(xml('OPS/toc.ncx').querySelector('navPoint navPoint text')?.textContent).toBe('灯塔')
  else expect(xml('OPS/nav.xhtml').querySelector('ol ol a')?.textContent).toBe('灯塔')
  expect(opf.querySelector('#art') !== null).toBe(sample !== 'noCover')
  expect(files.has('OPS/images/cover.png')).toBe(!['noCover', 'missingImage'].includes(sample))
  expect(files.has('OPS/text/b.xhtml')).toBe(sample !== 'missingChapter')
  expect(files.has('META-INF/encryption.xml')).toBe(sample === 'encrypted')
  expect(files.has('../outside.txt')).toBe(sample === 'traversal')
  if (sample === 'encrypted') expect(xml('META-INF/encryption.xml').querySelector('CipherReference')?.getAttribute('URI')).toBe('OPS/text/a.xhtml')
  if (sample === 'compressed') expect(files.get('OPS/repeated.txt')!.length).toBeGreaterThan(bytes.length * 50)
  if (sample === 'hazardous') {
    const body = xml('OPS/text/a.xhtml')
    for (const selector of ['script', 'form', 'a[onclick]', 'img[onerror]', 'a[href^="javascript:"]']) {
      expect(body.querySelector(selector)).not.toBeNull()
    }
    expect(files.get('OPS/book.css')?.toString()).toContain('@import')
    expect(body.querySelector('p')?.textContent).toBe('潮水在石阶上写了一行字。')
  }
})
