// @vitest-environment node
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { MAX_IMPORT_HEADER_BYTES, type ImportSource } from '../../src/main/formats/contracts'
import { probePdf, toPdfImportError } from '../../src/main/formats/pdf/probe'
import { ImportError } from '../../src/main/services/import/errors'
import { MAX_BOOK_BYTES } from '../../src/shared/models'
import { assertPdfHeader, PdfError, pdfError, readPdfSummary } from '../../src/shared/pdf/inspection'
import { pdfFixture } from '../fixtures/pdf'

const enc = (text: string) => new TextEncoder().encode(text)

function makeSource(overrides: Partial<ImportSource> = {}): ImportSource {
  const bytes = enc(pdfFixture('text'))
  return {
    filePath: path.resolve('books', 'sample.pdf'),
    fileName: 'sample.pdf',
    byteLength: bytes.byteLength,
    header: bytes.subarray(0, Math.min(bytes.byteLength, MAX_IMPORT_HEADER_BYTES)),
    ...overrides,
  }
}

type MockDoc = Parameters<typeof readPdfSummary>[0]

function makeDoc(overrides: Partial<MockDoc> = {}): MockDoc {
  return {
    numPages: 3,
    getMetadata: vi.fn(async () => ({ info: {}, metadata: null as never })),
    getOutline: vi.fn(async () => []),
    getDestination: vi.fn(async () => null),
    getPageIndex: vi.fn(async () => 0),
    ...overrides,
  }
}

describe('F21-03 PDF 文件头探测与 ImportSource 契约', () => {
  it.each([
    '%PDF-1.0\n', '%PDF-1.4\r\n', '%PDF-1.7\r', '%PDF-2.0   \n', '\uFEFF%PDF-1.7\n',
  ])('接受合法 PDF 文件头：%j', headerText => {
    const bytes = enc(headerText)
    expect(() => assertPdfHeader(bytes)).not.toThrow()
    expect(probePdf(makeSource({ byteLength: bytes.byteLength, header: bytes }))).toEqual({
      matched: true, format: 'pdf',
    })
  })

  it('支持仅采样 4 KiB 文件头的大 PDF，且不重开磁盘路径', () => {
    const sample = enc('%PDF-1.7\n' + 'a'.repeat(MAX_IMPORT_HEADER_BYTES))
    const header = sample.subarray(0, MAX_IMPORT_HEADER_BYTES)
    const missingPath = path.resolve('non-existent-folder', 'large.PDF')
    expect(probePdf(makeSource({
      filePath: missingPath,
      fileName: 'large.PDF',
      byteLength: MAX_BOOK_BYTES,
      header,
    }))).toEqual({ matched: true, format: 'pdf' })
  })

  it('非 .pdf 扩展名或隐藏名 .pdf 不匹配，不误判为 PDF', () => {
    for (const fileName of ['book.txt', 'book.epub', 'book.pdf.txt', '.pdf']) {
      expect(probePdf(makeSource({ fileName }))).toEqual({ matched: false })
    }
  })

  it('拒绝空文件、超限文件与伪装或非法版本文件头', () => {
    expect(() => assertPdfHeader(new Uint8Array(0), 0)).toThrow(expect.objectContaining({ code: 'EMPTY_FILE' }))
    expect(() => assertPdfHeader(enc('%PDF-1.7\n'), MAX_BOOK_BYTES + 1))
      .toThrow(expect.objectContaining({ code: 'CONTENT_TOO_LARGE' }))
    expect(() => probePdf(makeSource({ byteLength: 0, header: new Uint8Array(0) })))
      .toThrow(expect.objectContaining({ code: 'EMPTY_FILE' }))
    expect(() => probePdf(makeSource({
      byteLength: MAX_BOOK_BYTES + 1,
      header: enc('%PDF-1.7\n' + '0'.repeat(MAX_IMPORT_HEADER_BYTES - 9)),
    }))).toThrow(expect.objectContaining({ code: 'CONTENT_TOO_LARGE' }))

    for (const bad of [
      enc('plain text'),
      enc('%PDF-1.4'),
      enc('%PDF-1.8\n'),
      enc('%PDF-2.1\n'),
      enc('%PDF-0.9\n'),
      enc('junk%PDF-1.4\n'),
      enc('%PDF-1.4 extra\n'),
      new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]),
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    ]) {
      expect(() => assertPdfHeader(bad)).toThrow(expect.objectContaining({ code: 'INVALID_CONTENT' }))
      expect(() => probePdf(makeSource({ byteLength: bad.byteLength, header: bad })))
        .toThrow(expect.objectContaining({ code: 'INVALID_CONTENT' }))
    }
  })

  it('拒绝破坏采样契约或非法请求的输入', () => {
    expect(() => assertPdfHeader('not-bytes' as unknown as Uint8Array)).toThrow(expect.objectContaining({ code: 'INVALID_CONTENT' }))
    expect(() => assertPdfHeader(enc('%PDF-1.4\n'), 3)).toThrow(expect.objectContaining({ code: 'INVALID_CONTENT' }))
    expect(() => assertPdfHeader(enc('%PDF-1.4\n'), Number.NaN)).toThrow(expect.objectContaining({ code: 'INVALID_CONTENT' }))

    const validHeader = enc('%PDF-1.4\n')
    for (const bad of [
      makeSource({ filePath: 'relative/book.pdf' }),
      makeSource({ fileName: '' }),
      makeSource({ byteLength: -1, header: new Uint8Array(0) }),
      makeSource({ byteLength: 100, header: validHeader }),
      makeSource({ byteLength: 100, header: new Uint8Array(MAX_IMPORT_HEADER_BYTES + 1) }),
      makeSource({ header: 'bad' as unknown as Uint8Array }),
    ]) {
      expect(() => probePdf(bad)).toThrow(expect.objectContaining({ code: 'INVALID_REQUEST' }))
    }
  })
})

describe('F21-03 PDF 页数、元数据降级与目录解析', () => {
  it('校验页数合法性，拒绝 0 页或非正整数页数', async () => {
    for (const numPages of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(readPdfSummary(makeDoc({ numPages }))).rejects.toMatchObject({ code: 'INVALID_CONTENT' })
    }
  })

  it('Info 优先于 XMP，缺失或空白时降级至 XMP 与 null，并清理控制字符与超长代理对', async () => {
    const xmpValues: Record<string, unknown> = {
      'dc:title': '  XMP\u0000\u202e标题  ',
      'dc:creator': [' Alice \n', '   ', 123, 'Bob\u2066 '],
      'dc:description': '来自 XMP 的简介\t第二段',
    }
    const metadata = { get: (name: string) => xmpValues[name] ?? null } as never
    const fallbackSummary = await readPdfSummary(makeDoc({
      numPages: 5,
      getMetadata: async () => ({ info: { Title: ' \u0000 ', Author: null, Subject: '\u202e' }, metadata }),
    }))
    expect(fallbackSummary).toEqual({
      pageCount: 5,
      title: 'XMP 标题',
      author: 'Alice, Bob',
      description: '来自 XMP 的简介 第二段',
      outline: [],
      outlineTruncated: false,
    })

    const longWithSurrogate = 'a'.repeat(255) + '😀'
    const infoPriority = await readPdfSummary(makeDoc({
      numPages: 2,
      getMetadata: async () => ({
        info: { Title: longWithSurrogate, Author: 'Info 作者', Subject: 'Info 简介' },
        metadata,
      }),
    }))
    expect(infoPriority.title).toBe('a'.repeat(255))
    expect(infoPriority.author).toBe('Info 作者')
    expect(infoPriority.description).toBe('Info 简介')

    const emptySummary = await readPdfSummary(makeDoc({
      numPages: 1,
      getMetadata: async () => ({ info: null as unknown as object, metadata: null as never }),
    }))
    expect(emptySummary).toMatchObject({ title: null, author: null, description: null })
  })

  it('解析直接页码、对象引用与命名目标，保留有效分组并过滤外链、越界与无效目标', async () => {
    const getDestination = vi.fn(async (name: string) => {
      if (name === 'named-page-2') return [{ num: 12, gen: 0 }, { name: 'Fit' }]
      if (name === 'named-oob') return [99]
      if (name === 'named-missing') return null
      return 'not-an-array' as unknown as unknown[]
    })
    const getPageIndex = vi.fn(async (ref: { num: number; gen: number }) => {
      if (ref.num === 10) return 0
      if (ref.num === 12) return 2
      throw new Error('Unknown page ref')
    })

    const doc = makeDoc({
      numPages: 4,
      getDestination,
      getPageIndex,
      getOutline: async () => [
        {
          title: '外链分组',
          dest: null,
          url: 'https://example.com',
          unsafeUrl: undefined,
          items: [
            { title: '命名子章', dest: 'named-page-2', url: null, unsafeUrl: undefined, items: [] },
            { title: '纯外链', dest: null, url: 'https://evil.example', unsafeUrl: undefined, items: [] },
            { title: '伪装脚本外链', dest: [1], url: null, unsafeUrl: 'javascript:alert(1)', items: [] },
          ],
        },
        {
          title: '   ',
          dest: [{ num: 10, gen: 0 }],
          url: null,
          unsafeUrl: undefined,
          items: [
            { title: '数字零基页', dest: [3], url: null, unsafeUrl: undefined, items: [] },
            { title: '越界页', dest: 'named-oob', url: null, unsafeUrl: undefined, items: [] },
            { title: '缺失命名目标', dest: 'named-missing', url: null, unsafeUrl: undefined, items: [] },
            { title: '损坏引用', dest: [{ num: 999, gen: 0 }], url: null, unsafeUrl: undefined, items: [] },
            { title: '非数组命名目标', dest: 'malformed', url: null, unsafeUrl: undefined, items: [] },
          ],
        },
        {
          title: '空分组',
          dest: null,
          url: null,
          unsafeUrl: undefined,
          items: [
            { title: '负页码', dest: [-1], url: null, unsafeUrl: undefined, items: [] },
          ],
        },
      ] as never,
    })

    const summary = await readPdfSummary(doc)
    expect(summary.outlineTruncated).toBe(false)
    expect(summary.outline).toEqual([
      {
        title: '外链分组',
        locator: null,
        children: [
          { title: '命名子章', locator: { schemaVersion: 1, format: 'pdf', pageIndex: 2 }, children: [] },
        ],
      },
      {
        title: '未命名章节',
        locator: { schemaVersion: 1, format: 'pdf', pageIndex: 0 },
        children: [
          { title: '数字零基页', locator: { schemaVersion: 1, format: 'pdf', pageIndex: 3 }, children: [] },
        ],
      },
    ])
  })

  it('目录超过 32 层或 10,000 项时截断并标记 outlineTruncated，解析取消不吞错', async () => {
    let deep: Record<string, unknown> = { title: 'Leaf', dest: [0], url: null, items: [] }
    for (let i = 34; i >= 0; i -= 1) {
      deep = { title: `L${i}`, dest: [0], url: null, items: [deep] }
    }
    const deepSummary = await readPdfSummary(makeDoc({ getOutline: async () => [deep] as never }))
    expect(deepSummary.outlineTruncated).toBe(true)

    const many = Array.from({ length: 10_005 }, (_, i) => ({
      title: `Item ${i}`, dest: [0], url: null, items: [],
    }))
    const wideSummary = await readPdfSummary(makeDoc({ getOutline: async () => many as never }))
    expect(wideSummary.outlineTruncated).toBe(true)
    expect(wideSummary.outline).toHaveLength(10_000)

    const abortedDoc = makeDoc({
      getOutline: async () => [{ title: 'C1', dest: 'slow', url: null, items: [] }] as never,
      getDestination: async () => { throw new DOMException('aborted', 'AbortError') },
    })
    await expect(readPdfSummary(abortedDoc)).rejects.toMatchObject({ name: 'PdfError', code: 'CANCELLED' })
  })
})

describe('F21-03 稳定错误映射与路径隔离', () => {
  it.each([
    ['PasswordException', 'PASSWORD_REQUIRED', 'DRM_NOT_SUPPORTED'],
    ['InvalidPDFException', 'INVALID_CONTENT', 'INVALID_CONTENT'],
    ['FormatError', 'INVALID_CONTENT', 'INVALID_CONTENT'],
    ['MissingPDFException', 'FILE_NOT_READABLE', 'FILE_NOT_READABLE'],
    ['ResponseException', 'FILE_NOT_READABLE', 'FILE_NOT_READABLE'],
    ['AbortError', 'CANCELLED', 'CANCELLED'],
    ['AbortException', 'CANCELLED', 'CANCELLED'],
    ['RenderingCancelledException', 'CANCELLED', 'CANCELLED'],
    ['UnknownErrorException', 'INTERNAL_ERROR', 'INTERNAL_ERROR'],
  ] as const)('映射 %s 为稳定 PdfError(%s) 和 ImportError(%s) 且不透出底层路径', (rawName, pdfCode, importCode) => {
    const raw = Object.assign(new Error('Failed to open C:\\Users\\secret\\private.pdf'), { name: rawName })
    const mapped = pdfError(raw)
    expect(mapped).toBeInstanceOf(PdfError)
    expect(mapped.code).toBe(pdfCode)
    expect(mapped.message).not.toContain('C:\\Users')
    expect(mapped.message).not.toContain('private.pdf')

    const crossRealm = { name: rawName, message: 'D:\\secret\\book.pdf' }
    expect(pdfError(crossRealm).code).toBe(pdfCode)

    const importErr = toPdfImportError(raw)
    expect(importErr).toBeInstanceOf(ImportError)
    expect(importErr.code).toBe(importCode)
    expect(importErr.message).not.toContain('C:\\Users')
  })

  it('原样保留 PdfError 和 ImportError，抵御危险错误对象', () => {
    const existingPdf = new PdfError('EMPTY_FILE')
    expect(pdfError(existingPdf)).toBe(existingPdf)
    const existingImport = new ImportError('PATH_NOT_ALLOWED')
    expect(toPdfImportError(existingImport)).toBe(existingImport)

    const hostile = Object.defineProperty({}, 'name', {
      get() { throw new Error('C:\\secret\\getter') },
    })
    expect(pdfError(hostile).code).toBe('INTERNAL_ERROR')
    expect(pdfError(null).code).toBe('INTERNAL_ERROR')
    expect(pdfError('raw string').code).toBe('INTERNAL_ERROR')
  })
})
