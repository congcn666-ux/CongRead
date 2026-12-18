// @vitest-environment node
import { expect, it } from 'vitest'
import { readEpubArchive } from '../../src/main/formats/epub/archive'
import { parseEpubPackage } from '../../src/main/formats/epub/package'
import { parseXml } from '../../src/main/formats/epub/xml'
import { ImportError } from '../../src/main/services/import/errors'
import { epubEntries, epubFixture, type EpubCase } from '../fixtures/epub'

function files(sample: EpubCase = 'epub3') {
  return new Map(epubEntries(sample).map(([name, data]) => [name, Buffer.from(data)]))
}

it.each(['epub2', 'epub3'] as const)('从 %s 真实 ZIP 按 spine 而非清单顺序读取，解析嵌套导航、书目信息与封面', async sample => {
  const bytes = epubFixture(sample)
  const archive = await readEpubArchive({ byteLength: bytes.length, header: bytes.subarray(0, 128),
    fileName: 'test.epub', filePath: 'unused', async *readChunks() { yield bytes } }, new AbortController().signal)
  const book = parseEpubPackage(archive)
  expect(book).toMatchObject({ version: sample === 'epub2' ? 2 : 3, packagePath: 'OPS/book.opf', title: '潮声手记',
    author: '岑舟', description: '两段海岸笔记。', language: 'zh-CN', identifier: expect.stringMatching(/^urn:uuid:/),
    cover: { path: 'OPS/images/cover.png', mediaType: 'image/png' }, missing: [] })
  expect([...book.manifest.keys()].slice(0, 2)).toEqual(['b', 'a'])
  expect(book.spine.map(item => item.path)).toEqual(['OPS/text/a.xhtml', 'OPS/text/b.xhtml'])
  expect(book.navigation).toEqual([
    { title: '渡口', level: 0, spineIndex: 0, fragment: 'pier' },
    { title: '灯塔', level: 1, spineIndex: 1, fragment: 'lamp' },
  ])
})

it('缺封面可阅读，缺失引用另行报告，保留书内脚本供净化阶段处理', () => {
  expect(parseEpubPackage(files('noCover'))).toMatchObject({ cover: null, missing: [] })
  expect(parseEpubPackage(files('missingImage'))).toMatchObject({ cover: null, missing: ['OPS/images/cover.png'] })
  expect(parseEpubPackage(files('hazardous')).spine[0].properties).toContain('scripted')
})

it.each([['missingChapter', 'INVALID_CONTENT'], ['malformedOpf', 'INVALID_CONTENT'],
  ['encrypted', 'DRM_NOT_SUPPORTED']] as const)('样本 %s 返回产品错误 %s', (sample, code) => {
  expect(() => parseEpubPackage(files(sample))).toThrow(expect.objectContaining({ code }))
})

it.each([
  ['version="3.0"', 'version="4.0"', 'UNSUPPORTED_FORMAT'],
  ['idref="a"', 'idref="unknown"', 'INVALID_CONTENT'],
  ['id="b"', 'id="a"', 'INVALID_CONTENT'],
  ['text/a.xhtml', '../../secret.xhtml', 'PATH_NOT_ALLOWED'],
  ['text/a.xhtml', 'https://example.invalid/x', 'PATH_NOT_ALLOWED'],
  ['application/xhtml+xml', 'application/pdf', 'UNSUPPORTED_FORMAT'],
  ['<dc:creator>', '<dc:creator></dc:creator><dc:creator>', 'ok'],
])('清单变体 %s → %s', (pattern, replacement, code) => {
  const archive = files()
  const name = 'OPS/book.opf'
  archive.set(name, Buffer.from(archive.get(name)!.toString().replace(pattern, replacement)))
  if (code === 'ok') expect(parseEpubPackage(archive).author).toBe('岑舟')
  else expect(() => parseEpubPackage(archive)).toThrow(expect.objectContaining({ code }))
})

it('限制 XML 资源消耗，禁用内部实体，拒绝截断和无效编码，支持带 BOM 的 UTF-16', () => {
  for (const value of [Buffer.from('<a>'.repeat(100)), Buffer.from('<a></b>'), Buffer.from([0xff, 0x01]),
    Buffer.from('<!DOCTYPE a [<!ENTITY x SYSTEM "file:///private">]><a>&x;</a>')]) {
    expect(() => parseXml(value)).toThrow(ImportError)
  }
  expect(() => parseXml(Buffer.from('<root/>'), 4)).toThrow(expect.objectContaining({ code: 'CONTENT_TOO_LARGE' }))
  expect(parseXml(Buffer.from('\ufeff<书/>', 'utf16le')).name).toBe('书')
})
