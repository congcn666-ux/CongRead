// @vitest-environment node
import { createHash } from 'node:crypto'
import path from 'node:path'
import iconv from 'iconv-lite'
import { describe, expect, it, vi } from 'vitest'
import type { ImportSource } from '../../src/main/formats'
import { decodeText } from '../../src/main/formats/txt/decode'
import { readCanonicalTxt } from '../../src/main/formats/txt/stream'
import { digestTxtSource } from '../../src/main/services/import/digest'
import { MAX_BOOK_BYTES } from '../../src/shared/models'

function input(bytes: Buffer, chunkSize: number): ImportSource & { passes: ReturnType<typeof vi.fn> } {
  const passes = vi.fn()
  return { filePath: path.resolve('test.txt'), fileName: 'test.txt', byteLength: bytes.length,
    header: bytes.subarray(0, 4096), passes,
    async *readChunks() {
      passes()
      for (let offset = 0; offset < bytes.length; offset += chunkSize) yield bytes.subarray(offset, offset + chunkSize)
    } }
}
const signal = (): AbortSignal => new AbortController().signal

describe('TXT 流式规范化摘要', () => {
  it('BIG5 双字节字符与 CRLF 可以逐字节跨块，残缺尾字节拒绝解码', async () => {
    const bytes = iconv.encode('繁體中文\r\n閱讀測試', 'big5')
    async function decode(raw: Buffer) {
      let result = ''
      for await (const chunk of readCanonicalTxt(input(raw, 1), 'big5', signal())) result += chunk
      return result
    }
    expect(await decode(bytes)).toBe('繁體中文\n閱讀測試')
    await expect(decode(Buffer.concat([bytes, Buffer.from([0xa4])]))).rejects.toMatchObject({ code: 'DECODE_FAILED' })
  })

  it.each(['utf-8', 'gb18030'] as const)('%s 跨块解码与整体 MVP 解码完全等价，包括换行、四字节字符和 BOM', async (encoding) => {
    for (const text of ['正文\r\n\r\n结尾\r', 'a\rb\nc\r\nd\r\re', '山川𠀀😀湖海',
      '\uFEFF正文', '\uFEFF\uFEFF正文', '\uFEFF\uFEFF\uFEFF正文', '合法字符�']) {
      const bytes = encoding === 'utf-8' ? Buffer.from(text) : iconv.encode(text, encoding)
      // A literal replacement character in GB18030 is intentionally invalid under the MVP rules.
      if (encoding === 'gb18030' && text.includes('�')) continue
      const expected = decodeText(bytes)
      for (const size of [1, 2, 3, 7, 65536]) {
        const result = await digestTxtSource(input(bytes, size), signal())
        expect(result).toEqual({ sourceEncoding: expected.encoding, contentLength: expected.text.length,
          contentHash: createHash('sha256').update(expected.text, 'utf8').digest('hex') })
      }
    }
  })

  it('UTF-8 多字节字符和 CRLF 跨真实 64KiB 块时摘要与 UTF-16 长度正确', async () => {
    const bytes = Buffer.from(`${'a'.repeat(65535)}山𠀀\r\n${'b'.repeat(65529)}\r\n尾\r`)
    const expected = decodeText(bytes), source = input(bytes, 65536)
    const result = await digestTxtSource(source, signal())
    expect(result.contentLength).toBe(expected.text.length)
    expect(result.contentHash).toBe(createHash('sha256').update(expected.text).digest('hex'))
    expect(source.passes).toHaveBeenCalledTimes(1)
  })

  it('控制字符比例按全文计算，不因块边界改变阈值，也不会把合法 UTF-8 不可读正文回退为 GB18030', async () => {
    for (const accepted of [false, true]) {
      const bytes = Buffer.from(`${'a'.repeat(accepted ? 100 : 99)}\x01`), source = input(bytes, 1)
      if (accepted) await expect(digestTxtSource(source, signal())).resolves.toMatchObject({ sourceEncoding: 'utf-8' })
      else await expect(digestTxtSource(source, signal())).rejects.toMatchObject({ code: 'DECODE_FAILED' })
      expect(source.passes).toHaveBeenCalledTimes(1)
    }
  })

  it('拒绝已采样边界之外的 NUL、UTF-8 EOF 截断和 GB18030 非往返字节', async () => {
    for (const suffix of [Buffer.from([0]), Buffer.from([0xff]), Buffer.from([0x81, 0x30, 0x81]),
      Buffer.from([0x80])]) {
      const source = input(Buffer.concat([Buffer.alloc(5000, 0x61), suffix]), 19)
      await expect(digestTxtSource(source, signal())).rejects.toMatchObject({ code: 'DECODE_FAILED' })
    }
  })

  it('拒绝短读、增长、超限和过大输入块，不返回不完整摘要', async () => {
    const source = input(Buffer.from('可读正文'), 3)
    for (const byteLength of [source.byteLength - 1, source.byteLength + 1]) {
      await expect(digestTxtSource({ ...source, byteLength }, signal())).rejects.toMatchObject({ code: 'FILE_NOT_READABLE' })
    }
    await expect(digestTxtSource({ ...source, byteLength: MAX_BOOK_BYTES + 1 }, signal()))
      .rejects.toMatchObject({ code: 'CONTENT_TOO_LARGE' })
    await expect(digestTxtSource(input(Buffer.alloc(65537, 0x61), 65537), signal()))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    for (const byteLength of [-1, NaN, Infinity]) {
      await expect(digestTxtSource({ ...source, byteLength }, signal())).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    }
  })

  it('20MiB 摘要逐块处理，不拼接完整文件或字符串', async () => {
    const block = Buffer.alloc(65536, 0x61), chunkCount = MAX_BOOK_BYTES / block.length
    let delivered = 0, processed = 0
    const source: ImportSource = { filePath: path.resolve('large.txt'), fileName: 'large.txt',
      byteLength: MAX_BOOK_BYTES, header: block.subarray(0, 4096),
      async *readChunks() {
        for (let index = 0; index < chunkCount; index += 1) {
          // The consumer must have processed the previous block before requesting the next.
          expect(processed).toBe(delivered)
          delivered += 1; yield block
        }
      } }
    const expected = createHash('sha256')
    for (let index = 0; index < chunkCount; index += 1) expected.update(block)
    const concat = vi.spyOn(Buffer, 'concat').mockImplementation(() => { throw new Error('whole-file accumulation forbidden') })
    try {
      const result = await digestTxtSource(source, signal(), { onRawChunk: () => { processed += 1 } })
      expect(result.contentLength).toBe(MAX_BOOK_BYTES); expect(result.contentHash).toBe(expected.digest('hex'))
      expect(delivered).toBe(chunkCount); expect(processed).toBe(chunkCount); expect(concat).not.toHaveBeenCalled()
    } finally { concat.mockRestore() }
  })

  it('开始前或读取中取消，不泄漏 reason，也不会重读以尝试其他编码', async () => {
    for (const early of [true, false]) {
      const controller = new AbortController(), source = input(Buffer.alloc(10000, 0x61), 4096)
      if (early) controller.abort(new Error('private/source.txt secret'))
      await expect(digestTxtSource(source, controller.signal, { onRawChunk: () => controller.abort('private secret') }))
        .rejects.toMatchObject({ code: 'CANCELLED', message: '已取消导入。' })
      expect(source.passes).toHaveBeenCalledTimes(early ? 0 : 1)
    }
  })
})

it.each(['utf-8', 'gb18030'] as const)('Q19 %s 四字节字符在真实块的三个切分点不拆开代理对', async encoding => {
  const size = 64 * 1024
  for (const split of [1, 2, 3]) {
    const prefix = 'a'.repeat(size - split)
    const text = prefix + '𠀀' + 'b'.repeat(size - 5 + split) + '\r\n末尾'
    const bytes = iconv.encode(text, encoding)
    expect(bytes[2 * size - 1]).toBe(13)
    const parts = []
    for await (const part of readCanonicalTxt(input(bytes, size), encoding, signal())) {
      expect(part).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/)
      parts.push(part)
    }
    const decoded = parts.join('')
    expect(decoded).toBe(text.replace('\r\n', '\n'))
    expect(decoded.indexOf('末尾')).toBe(2 * size - 2)
  }
})
