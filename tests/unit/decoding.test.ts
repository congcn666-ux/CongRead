import iconv from 'iconv-lite'
import { describe, expect, it } from 'vitest'
import { decodeText } from '../../src/main/services/book-import-service'

describe('中文文本解码', () => {
  it('读取带 BOM 和不带 BOM 的 UTF-8', () => {
    expect(decodeText(Buffer.from('\uFEFF中文\r\n段落')).text).toBe('中文\n段落')
    expect(decodeText(Buffer.from('中文标点，。', 'utf8'))).toEqual({
      text: '中文标点，。',
      encoding: 'utf-8',
    })
  })

  it('读取 GB18030 中文', () => {
    const result = decodeText(iconv.encode('窗前明月光\r\n疑是地上霜', 'gb18030'))
    expect(result).toEqual({ text: '窗前明月光\n疑是地上霜', encoding: 'gb18030' })
  })

  it('拒绝包含空字节的二进制内容', () => {
    expect(() => decodeText(Buffer.from([0, 1, 2, 3]))).toThrow('纯文本')
  })
})

