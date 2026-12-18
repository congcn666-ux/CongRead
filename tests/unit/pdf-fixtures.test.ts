import { describe, expect, it } from 'vitest'
import { pdfCases, pdfFixture } from '../fixtures/pdf'
import { assemblePdf } from '../fixtures/pdf/minimal'

describe('自建 PDF 样本结构', () => {
  it.each(pdfCases)('%s 可重复生成，正常文档的交叉引用指向实际对象', kind => {
    const source = pdfFixture(kind)
    expect(source).toBe(pdfFixture(kind))
    expect(source.startsWith('%PDF-1.4')).toBe(true)
    if (kind === 'damaged') {
      expect(source).not.toContain('%%EOF')
      return
    }
    const start = Number(source.match(/startxref\n(\d+)\n%%EOF\n$/)?.[1])
    const [header, size, free, ...entries] = source.slice(start, source.indexOf('trailer')).trimEnd().split('\n')
    expect(header).toBe('xref')
    expect(size).toBe('0 ' + (entries.length + 1))
    expect(free).toBe('0000000000 65535 f ')
    expect(entries.every((entry, index) =>
      source.startsWith(`${index + 1} 0 obj\n`, Number(entry.slice(0, 10))))).toBe(true)
  })

  it('拒绝会使字节偏移与字符串长度不一致的对象', () => {
    expect(() => assemblePdf(['未编码文字'])).toThrow('ASCII')
  })
})
