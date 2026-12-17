import { createHash } from 'node:crypto'
import { read } from 'node:fs'
import { promisify } from 'node:util'
import type { TxtLocator } from '../../shared/locator'
import { AppError } from './errors'
import type { ChapterCanonicalCapability } from './chapters/canonical-capability'

const readBytes = promisify(read)
const EXCERPT_LENGTH = 120

export function bookmarkExcerpt(text: string, offset: number, atEnd = offset === text.length): string {
  let start = atEnd ? Math.max(0, offset - EXCERPT_LENGTH) : offset
  if (start > 0 && /[\uDC00-\uDFFF]/u.test(text.charAt(start))) start--
  return text.slice(start, start + EXCERPT_LENGTH).replace(/[\uD800-\uDBFF]$/u, '')
}

/** An AppError survives the connection's transaction/rollback error mapping. */
export class BookmarkConflict extends AppError {
  constructor() { super('STORAGE_FAILED', '书签位置或正文版本已变更。') }
}

export async function readAnnotationExcerpt(file: ChapterCanonicalCapability, contentHash: string,
  contentLength: number, locator: TxtLocator, assertActive: () => void, end: TxtLocator | null = null): Promise<string> {
  const { offset, quote } = locator
  const start = offset === contentLength ? Math.max(0, offset - EXCERPT_LENGTH) : offset
  const first = Math.max(0, Math.min(start - 1, offset - (quote?.prefix?.length ?? 0),
    end ? end.offset - (end.quote?.prefix?.length ?? 0) : offset))
  const last = Math.max(start + EXCERPT_LENGTH, offset + (quote?.exact.length ?? 0) + (quote?.suffix?.length ?? 0),
    end ? end.offset + (end.quote?.exact.length ?? 0) + (end.quote?.suffix?.length ?? 0) + 1 : 0)
  const hash = createHash('sha256'), decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  const buffer = Buffer.allocUnsafe(64 * 1024)
  let window = '', units = 0, position = 0
  const capture = (part: string) => {
    if (units < last && units + part.length > first) {
      window += part.slice(Math.max(0, first - units), last - units)
    }
    units += part.length
    if (units > contentLength) throw new BookmarkConflict()
  }
  while (position < file.source.size) {
    assertActive()
    const { bytesRead } = await readBytes(file.handle, buffer, 0, Math.min(buffer.length, file.source.size - position), position)
    if (bytesRead === 0) throw new BookmarkConflict()
    position += bytesRead
    const bytes = buffer.subarray(0, bytesRead)
    hash.update(bytes)
    capture(decoder.decode(bytes, { stream: true }))
  }
  capture(decoder.decode())
  if (units !== contentLength || hash.digest('hex') !== contentHash) throw new BookmarkConflict()
  const anchor = offset - first
  for (const point of [locator, end]) {
    if (!point?.quote) continue
    const { exact, prefix, suffix } = point.quote
    const at = point.offset - first
    if (!window.startsWith(exact, at) || (prefix && !window.endsWith(prefix, at)) ||
      (suffix && !window.startsWith(suffix, at + exact.length))) throw new BookmarkConflict()
  }
  if (end) {
    const to = end.offset - first
    if (/[\uDC00-\uDFFF]/u.test(window.charAt(anchor)) || /[\uDC00-\uDFFF]/u.test(window.charAt(to))) {
      throw new AppError('INVALID_REQUEST', '选区必须包含完整字符。')
    }
    return window.slice(anchor, to)
  }

  // UTF-16 anchors can land inside an emoji. Keep the exact locator but display whole characters.
  return bookmarkExcerpt(window, anchor, offset === contentLength)
}
