// @vitest-environment node
import { randomBytes } from 'node:crypto'
import { crc32, deflateRawSync } from 'node:zlib'
import { expect, it } from 'vitest'
import { readEpubArchive, EPUB_LIMITS } from '../../src/main/formats/epub/archive'
import { epubEntries, epubFixture } from '../fixtures/epub'
import { fixtureZip } from '../fixtures/epub/zip'

function read(bytes: Buffer, signal = new AbortController().signal, byteLength = bytes.length) {
  return readEpubArchive({ fileName: '样本.epub', filePath: 'unused', header: bytes.subarray(0, 256), byteLength,
    async *readChunks() { yield bytes.subarray(0, 53); yield bytes.subarray(53) } }, signal)
}

function patch(bytes: Buffer, index: number, change: (central: number, local: number) => void) {
  let cursor = bytes.readUInt32LE(bytes.length - 6)
  for (let i = 0; i < index; i++) cursor += 46 + bytes.readUInt16LE(cursor + 28)
  change(cursor, bytes.readUInt32LE(cursor + 42))
}

it.each(['epub2', 'epub3', 'noCover', 'hazardous', 'encrypted'] as const)('限量读取 %s 所有文件，保留供解析层判断的标记', async sample => {
  const files = await read(epubFixture(sample))
  for (const [name, body] of epubEntries(sample)) expect(files.get(name)?.equals(Buffer.from(body))).toBe(true)
})

it.each(['../bad', 'OPS/../escape', '/abs', 'C:/book', 'OPS\\bad', 'a//b', 'a/./b', 'a/%2E%2e/b',
  'a/%252e%252e/b', 'a/CON.txt', 'OPS/book.opf', 'ops/BOOK.OPF', 'file:stream', 'a\0b'])('拒绝路径或别名 %s', async name => {
  await expect(read(fixtureZip([...epubEntries(), [name, 'bad']]))).rejects.toMatchObject({ code: 'PATH_NOT_ALLOWED' })
})

it('拒绝符号链接、加密标记、错误 CRC、头部错配和截断', async () => {
  for (const [field, code] of [['link', 'PATH_NOT_ALLOWED'], ['encrypted', 'DRM_NOT_SUPPORTED'],
    ['crc', 'INVALID_CONTENT'], ['name', 'INVALID_CONTENT'], ['offset', 'INVALID_CONTENT']]) {
    const bytes = epubFixture()
    patch(bytes, 1, (central, local) => {
      if (field === 'link') bytes.writeUInt16LE(0o120777, central + 40)
      if (field === 'encrypted') bytes.writeUInt16LE(1, central + 8)
      if (field === 'crc') { bytes.writeUInt32LE(0, central + 16); bytes.writeUInt32LE(0, local + 14) }
      if (field === 'name') bytes[local + 30] = 0
      if (field === 'offset') bytes.writeUInt32LE(0, central + 42)
    })
    await expect(read(bytes)).rejects.toMatchObject({ code })
  }
  await expect(read(epubFixture('truncated'))).rejects.toMatchObject({ code: 'INVALID_CONTENT' })
})

it('拒绝超量条目、超大单项、过高压缩比、虚报解压量和累计超限', async () => {
  const excessive = { code: 'CONTENT_TOO_LARGE' }
  const count = epubFixture()
  count.writeUInt16LE(EPUB_LIMITS.entries + 1, count.length - 12)
  await expect(read(count)).rejects.toMatchObject(excessive)
  await expect(read(epubFixture('compressed'))).rejects.toMatchObject(excessive)
  await expect(read(epubFixture(), undefined, EPUB_LIMITS.entryBytes + 1)).rejects.toMatchObject(excessive)
  for (const size of [1, EPUB_LIMITS.entryBytes + 1]) {
    const bytes = epubFixture()
    patch(bytes, 1, (central, local) => {
      bytes.writeUInt32LE(size, local + 22)
      bytes.writeUInt32LE(size, central + 24)
    })
    await expect(read(bytes)).rejects.toMatchObject(excessive)
  }
  const entries = epubEntries()
  const data = randomBytes(110000)
  const bytes = fixtureZip([...entries, ...Array.from({ length: 5 }, (_, i) => ['OPS/' + i, data] as const)])
  for (let i = 0; i < 5; i++) patch(bytes, entries.length + i, (central, local) => {
    bytes.writeUInt32LE(EPUB_LIMITS.entryBytes, central + 24)
    bytes.writeUInt32LE(EPUB_LIMITS.entryBytes, local + 22)
  })
  await expect(read(bytes)).rejects.toMatchObject(excessive)
})

it('取消和输入长度变化均不返回部分资源', async () => {
  const bytes = epubFixture()
  await expect(read(bytes, AbortSignal.abort())).rejects.toMatchObject({ code: 'CANCELLED' })
  await expect(read(bytes, undefined, bytes.length - 1)).rejects.toMatchObject({ code: 'INVALID_CONTENT' })
})

it('拒绝以压缩流末尾填充字节稀释压缩比的条目', async () => {
  const bytes = epubFixture()
  const content = Buffer.alloc(4096, 65)
  const compressed = deflateRawSync(content)
  patch(bytes, 1, (central, local) => {
    const size = bytes.readUInt32LE(central + 20)
    expect(compressed.length).toBeLessThan(size)
    compressed.copy(bytes, local + 30 + bytes.readUInt16LE(local + 26))
    for (const offset of [central + 16, local + 14]) {
      bytes.writeUInt32LE(crc32(content), offset)
      bytes.writeUInt32LE(content.length, offset + 8)
    }
  })
  await expect(read(bytes)).rejects.toMatchObject({ code: 'INVALID_CONTENT' })
})

it('解压 20 MiB 边界资源时可取消，不让稍后的 CRC 错误覆盖取消，之后仍可重试', async () => {
  const payload = Buffer.alloc(EPUB_LIMITS.entryBytes)
  randomBytes(160 * 1024).copy(payload)
  const bytes = fixtureZip([epubEntries()[0]!, ['OPS/large.bin', payload]])
  const broken = Buffer.from(bytes)
  patch(broken, 1, (central, local) => {
    const crc = (broken.readUInt32LE(central + 16) ^ 1) >>> 0
    broken.writeUInt32LE(crc, central + 16)
    broken.writeUInt32LE(crc, local + 14)
  })
  const controller = new AbortController()
  const pending = read(broken, controller.signal)
  setImmediate(() => controller.abort())
  await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' })
  expect((await read(bytes)).get('OPS/large.bin')?.equals(payload)).toBe(true)
})

it('读取最后一块后取消，优先于损坏的目录检查', async () => {
  const bytes = epubFixture('truncated')
  const controller = new AbortController()
  await expect(readEpubArchive({
    fileName: 'sample.epub', filePath: 'unused', header: bytes.subarray(0, 256), byteLength: bytes.length,
    async *readChunks() { yield bytes; controller.abort() },
  }, controller.signal)).rejects.toMatchObject({ code: 'CANCELLED' })
})
