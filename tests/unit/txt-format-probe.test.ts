// @vitest-environment node
import iconv from 'iconv-lite'
import { describe, expect, it } from 'vitest'
import { assertTxtHeader } from '../../src/main/formats/txt/probe'

describe('TXT 有界文件头探测', () => {
  it.each([
    ['PDF', Buffer.from('%PDF-1.7\nplain printable trailer')],
    ['ZIP/EPUB', Buffer.from([0x50, 0x4b, 3, 4, 0, 0])],
    ['empty ZIP', Buffer.from([0x50, 0x4b, 5, 6])],
    ['ZIP descriptor', Buffer.from([0x50, 0x4b, 7, 8])],
    ['PNG', Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10])],
    ['JPEG', Buffer.from([0xff, 0xd8, 0xff, 0xe0])],
    ['GIF87', Buffer.from('GIF87a')], ['GIF89', Buffer.from('GIF89a')],
    ['GZIP', Buffer.from([0x1f, 0x8b, 8, 0])],
    ['OLE', Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])],
    ['ELF', Buffer.from([0x7f, 0x45, 0x4c, 0x46, 1, 1])],
    ['UTF16LE', Buffer.from([0xff, 0xfe, 0x41, 0])],
    ['UTF16BE', Buffer.from([0xfe, 0xff, 0, 0x41])],
  ])('拒绝 %s 内容，不因改名 TXT 而成为可读文本', (_format, bytes) => {
    expect(() => assertTxtHeader(bytes, bytes.length)).toThrow(expect.objectContaining({ code: 'INVALID_CONTENT' }))
  })

  it('拒绝可辨认但截断的二进制签名和不完整的编码/BOM', () => {
    for (const bytes of [Buffer.from('%PDF'), Buffer.from([0x50, 0x4b, 3]),
      Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from([0xff, 0xd8]), Buffer.from([0x1f, 0x8b])]) {
      expect(() => assertTxtHeader(bytes, bytes.length)).toThrow(expect.objectContaining({ code: 'INVALID_CONTENT' }))
    }
    for (const bytes of [Buffer.from([0xef]), Buffer.from([0xef, 0xbb]),
      Buffer.from([0xe4]), Buffer.from([0x81, 0x30, 0x81]), Buffer.from([0xff])]) {
      expect(() => assertTxtHeader(bytes, bytes.length)).toThrow(expect.objectContaining({ code: 'DECODE_FAILED' }))
    }
  })

  it('空文件、只有 BOM/空白、NUL 和高比例控制字符不作为 TXT', () => {
    expect(() => assertTxtHeader(Buffer.alloc(0), 0)).toThrow(expect.objectContaining({ code: 'EMPTY_FILE' }))
    for (const text of ['\uFEFF', ' \r\n\t']) {
      const bytes = Buffer.from(text)
      expect(() => assertTxtHeader(bytes, bytes.length)).toThrow(expect.objectContaining({ code: 'EMPTY_FILE' }))
    }
    for (const bytes of [Buffer.from([0]), Buffer.from('正常文字\x01\x02\x03')]) {
      expect(() => assertTxtHeader(bytes, bytes.length)).toThrow(expect.objectContaining({ code: 'DECODE_FAILED' }))
    }
  })

  it('ASCII 相似前缀、UTF-8 BOM 与 GB18030 中文仍可导入', () => {
    for (const text of ['PDF 格式介绍', '%PD 是文本', 'PK 压缩说明', 'MZ 程序格式', 'GIF 图像说明',
      'GIF8 是文字', 'A', '\uFEFF山海\r\n正文', '《小说》第一章\n山川', '合法 UTF-8 字符：�']) {
      const bytes = Buffer.from(text)
      expect(() => assertTxtHeader(bytes, bytes.length)).not.toThrow()
    }
    const gbBytes = iconv.encode('中文全角：山川\r\n湖海', 'gb18030')
    expect(() => assertTxtHeader(gbBytes, gbBytes.length)).not.toThrow()
  })

  it.each([
    ['UTF-8 三字节', Buffer.from('山')], ['UTF-8 四字节', Buffer.from('😀')],
    ['GB18030 双字节', iconv.encode('山', 'gb18030')],
    ['GB18030 四字节', iconv.encode('𠀀', 'gb18030')],
  ])('%s 在 4096 字节边界被截开时不误报文件损坏', (_label, character) => {
    for (let cut = 1; cut < character.length; cut += 1) {
      const bytes = Buffer.concat([Buffer.alloc(4096 - cut, 0x61), character, Buffer.from('结尾')])
      expect(() => assertTxtHeader(bytes.subarray(0, 4096), bytes.length)).not.toThrow()
    }
    // A whitespace-only sample is not evidence that a larger file has no body.
    const bytes = Buffer.from(`${' '.repeat(4096)}正文`)
    expect(() => assertTxtHeader(bytes.subarray(0, 4096), bytes.length)).not.toThrow()
  })

  it('拒绝不完整的采样契约，不补读路径或接受不受限输入', () => {
    for (const [header, size] of [[Buffer.alloc(0), 1], [Buffer.alloc(1), 2], [Buffer.alloc(4097), 4097],
      [Buffer.alloc(2), 1], [Buffer.alloc(1), -1], [Buffer.alloc(1), Infinity]] as const) {
      expect(() => assertTxtHeader(header, size)).toThrow(expect.objectContaining({ code: 'INVALID_REQUEST' }))
    }
  })
})
