import type { PDFDocumentProxy } from 'pdfjs-dist'
import { createPdfLocator, type PdfLocator } from '../locator'
import { MAX_BOOK_BYTES } from '../models'

const messages = {
  EMPTY_FILE: 'PDF 文件为空。',
  CONTENT_TOO_LARGE: 'PDF 文件不能超过 20 MiB（20,971,520 字节）。',
  INVALID_CONTENT: 'PDF 文件头无效、内容损坏或没有可用页面。',
  PASSWORD_REQUIRED: '此 PDF 需要密码，暂不支持打开。',
  FILE_NOT_READABLE: '无法读取 PDF 文件。',
  CANCELLED: '已取消 PDF 解析。',
  INTERNAL_ERROR: 'PDF 解析失败，请重试。',
} as const

export type PdfErrorCode = keyof typeof messages

export class PdfError extends Error {
  constructor(readonly code: PdfErrorCode) {
    super(messages[code])
    this.name = 'PdfError'
  }
}

export function pdfError(error: unknown): PdfError {
  if (error instanceof PdfError) return error
  let name = ''
  try {
    if (error && typeof error === 'object' && 'name' in error && typeof error.name === 'string') {
      name = error.name
    }
  } catch { /* Untrusted error objects never leak or crash error mapping. */ }
  switch (name) {
    case 'PasswordException': return new PdfError('PASSWORD_REQUIRED')
    case 'InvalidPDFException':
    case 'FormatError': return new PdfError('INVALID_CONTENT')
    case 'MissingPDFException':
    case 'ResponseException': return new PdfError('FILE_NOT_READABLE')
    case 'AbortError':
    case 'AbortException':
    case 'RenderingCancelledException': return new PdfError('CANCELLED')
    default: return new PdfError('INTERNAL_ERROR')
  }
}

/** Only inspect the prefix supplied by the source service, never reopen its path. */
export function assertPdfHeader(header: Uint8Array, size = header.byteLength) {
  if (!(header instanceof Uint8Array) || !Number.isSafeInteger(size) || size < header.byteLength) {
    throw new PdfError('INVALID_CONTENT')
  }
  if (!size) throw new PdfError('EMPTY_FILE')
  if (size > MAX_BOOK_BYTES) throw new PdfError('CONTENT_TOO_LARGE')
  const prefix = String.fromCharCode(...header.subarray(0, 32))
  if (!/^(?:\xEF\xBB\xBF)?%PDF-(?:1\.[0-7]|2\.0)[ \t]*(?:\r|\n)/.test(prefix)) {
    throw new PdfError('INVALID_CONTENT')
  }
}

export interface PdfOutlineItem {
  title: string
  locator: PdfLocator | null
  children: PdfOutlineItem[]
}

export interface PdfSummary {
  pageCount: number
  title: string | null
  author: string | null
  description: string | null
  outline: PdfOutlineItem[]
  outlineTruncated: boolean
}

type PdfSource = Pick<PDFDocumentProxy, 'numPages' | 'getMetadata' | 'getOutline' | 'getDestination' | 'getPageIndex'>
type Outline = NonNullable<Awaited<ReturnType<PdfSource['getOutline']>>>

function clean(value: unknown, limit = 256): string | null {
  if (typeof value !== 'string') return null
  return value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, limit).replace(/[\ud800-\udbff]$/, '').trim() || null
}

export type PdfDestinationSource = Pick<PdfSource, 'numPages' | 'getDestination' | 'getPageIndex'>

export async function resolvePdfDestination(doc: PdfDestinationSource, item: {
  dest?: unknown
  url?: unknown
  unsafeUrl?: unknown
}): Promise<PdfLocator | null> {
  if (!item.dest || item.url || item.unsafeUrl) return null
  try {
    const dest = typeof item.dest === 'string' ? await doc.getDestination(item.dest) : item.dest
    if (!Array.isArray(dest)) return null
    const ref: unknown = dest[0]
    const page = typeof ref === 'number' ? ref
      : ref && typeof ref === 'object' && 'num' in ref && 'gen' in ref &&
        typeof ref.num === 'number' && typeof ref.gen === 'number' &&
        Number.isSafeInteger(ref.num) && Number.isSafeInteger(ref.gen)
        ? await doc.getPageIndex({ num: ref.num, gen: ref.gen }) : -1
    return Number.isSafeInteger(page) && page >= 0 && page < doc.numPages ? createPdfLocator(page) : null
  } catch (error) {
    const mapped = pdfError(error)
    if (mapped.code === 'CANCELLED') throw mapped
    return null
  }
}

export async function readPdfSummary(doc: PdfSource): Promise<PdfSummary> {
  if (!Number.isSafeInteger(doc.numPages) || doc.numPages < 1) throw new PdfError('INVALID_CONTENT')
  try {
    const meta = await doc.getMetadata()
    const fields = (meta?.info ?? {}) as Record<string, unknown>
    const metadata = meta?.metadata ?? null
    const title = clean(fields.Title) ?? clean(metadata?.get('dc:title'))
    const creator = metadata?.get('dc:creator')
    const xmpAuthor = Array.isArray(creator)
      ? clean(creator.map(item => clean(item)).filter(Boolean).join(', '))
      : clean(creator)
    const author = clean(fields.Author) ?? xmpAuthor
    const description = clean(fields.Subject, 4000) ?? clean(metadata?.get('dc:description'), 4000)
    let remaining = 10_000
    let outlineTruncated = false
    async function visit(items: Outline, depth: number): Promise<PdfOutlineItem[]> {
      const result: PdfOutlineItem[] = []
      for (const item of items) {
        if (remaining <= 0 || depth >= 32) { outlineTruncated = true; break }
        remaining--
        const locator = await resolvePdfDestination(doc, item)
        const children = await visit(item.items ?? [], depth + 1)
        if (locator || children.length) result.push({ title: clean(item.title) ?? '未命名章节', locator, children })
      }
      return result
    }
    const outline = await visit(await doc.getOutline() ?? [], 0)
    return { pageCount: doc.numPages, title, author, description, outline, outlineTruncated }
  } catch (error) {
    throw pdfError(error)
  }
}
