import { crc32, createInflateRaw } from 'node:zlib'
import { MAX_BOOK_BYTES, MAX_CANONICAL_TEXT_BYTES } from '../../../shared/models'
import { ImportError, type ImportErrorCode } from '../../services/import/errors'
import type { ImportSource } from '../contracts'

export const EPUB_LIMITS = Object.freeze({
  entries: 4096, entryBytes: MAX_BOOK_BYTES, expandedBytes: MAX_CANONICAL_TEXT_BYTES,
  ratio: 200, nameBytes: 1024,
})

function requireZip(ok: unknown, code: ImportErrorCode = 'INVALID_CONTENT', limit?: 'resource'): asserts ok {
  if (!ok) throw new ImportError(code, limit ? { limit } : undefined)
}

export function safeEpubPath(name: string) {
  if (!name || Buffer.byteLength(name) > EPUB_LIMITS.nameBytes ||
    /[\\:\u0000-\u001f\u007f?#]/u.test(name) || /%(?:2e|2f|5c|00|25|3a)/i.test(name)) return false
  const segments = name.split('/')
  return segments.length <= 64 && segments.every(part => part.length > 0 && !/[. ]$/.test(part) &&
    !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part))
}

interface Entry {
  name: string
  start: number
  end: number
  offset: number
  next: number
  size: number
  crc: number
  method: number
  directory: boolean
}

function directory(bytes: Buffer) {
  let footer = bytes.length - 22
  const first = Math.max(0, footer - 65535)
  while (footer >= first && (bytes.readUInt32LE(footer) !== 0x06054b50 ||
    footer + 22 + bytes.readUInt16LE(footer + 20) !== bytes.length)) footer--
  requireZip(footer >= first)
  const count = bytes.readUInt16LE(footer + 10)
  const central = bytes.readUInt32LE(footer + 16)
  requireZip(count <= EPUB_LIMITS.entries, 'CONTENT_TOO_LARGE', 'resource')
  requireZip(count && bytes.readUInt32LE(footer + 4) === 0 && bytes.readUInt16LE(footer + 8) === count &&
    central + bytes.readUInt32LE(footer + 12) === footer)
  const names = new Set<string>()
  const entries: Entry[] = []
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  let cursor = central
  let expanded = 0
  for (let i = 0; i < count; i++) {
    requireZip(cursor + 46 <= footer && bytes.readUInt32LE(cursor) === 0x02014b50)
    const flags = bytes.readUInt16LE(cursor + 8)
    const method = bytes.readUInt16LE(cursor + 10)
    const crc = bytes.readUInt32LE(cursor + 16)
    const packed = bytes.readUInt32LE(cursor + 20)
    const size = bytes.readUInt32LE(cursor + 24)
    const length = bytes.readUInt16LE(cursor + 28)
    const offset = bytes.readUInt32LE(cursor + 42)
    const mode = bytes.readUInt16LE(cursor + 40) & 0xf000
    requireZip(!(flags & 0x41), 'DRM_NOT_SUPPORTED')
    requireZip((method === 0 || method === 8) && !(flags & ~0x80e), 'UNSUPPORTED_FORMAT')
    requireZip(bytes.readUInt16LE(cursor + 34) === 0 && length <= EPUB_LIMITS.nameBytes &&
      cursor + 46 + length <= footer && offset + 30 <= central)
    const raw = bytes.subarray(cursor + 46, cursor + 46 + length)
    const decoded = decoder.decode(raw)
    const isDir = decoded.endsWith('/')
    const name = (isDir ? decoded.slice(0, -1) : decoded).normalize('NFC')
    const key = name.toLowerCase()
    requireZip(safeEpubPath(name) && !names.has(key) && (!mode || mode === (isDir ? 0x4000 : 0x8000)), 'PATH_NOT_ALLOWED')
    names.add(key)
    expanded += size
    requireZip(size <= EPUB_LIMITS.entryBytes && expanded <= EPUB_LIMITS.expandedBytes &&
      size <= packed * EPUB_LIMITS.ratio, 'CONTENT_TOO_LARGE', 'resource')
    requireZip((!isDir || size === 0) && (method !== 0 || packed === size))
    requireZip(bytes.readUInt32LE(offset) === 0x04034b50 && bytes.readUInt16LE(offset + 6) === flags &&
      bytes.readUInt16LE(offset + 8) === method && bytes.readUInt16LE(offset + 26) === length &&
      bytes.subarray(offset + 30, offset + 30 + length).equals(raw))
    const start = offset + 30 + length + bytes.readUInt16LE(offset + 28)
    const end = start + packed
    requireZip(end <= central)
    let next = end
    if (flags & 8) {
      requireZip(next + 12 <= central)
      if (bytes.readUInt32LE(next) === 0x08074b50) next += 4
      requireZip(next + 12 <= central && bytes.subarray(next, next + 12).equals(bytes.subarray(cursor + 16, cursor + 28)))
      next += 12
    } else requireZip(bytes.subarray(offset + 14, offset + 26).equals(bytes.subarray(cursor + 16, cursor + 28)))
    entries.push({ name, start, end, offset, next, size, crc, method, directory: isDir })
    cursor += 46 + length + bytes.readUInt16LE(cursor + 30) + bytes.readUInt16LE(cursor + 32)
  }
  requireZip(cursor === footer)
  entries.sort((a, b) => a.offset - b.offset)
  const mime = entries[0]
  requireZip(mime.name === 'mimetype' && mime.offset === 0 && mime.start === 38 && mime.method === 0 &&
    bytes.subarray(mime.start, mime.end).equals(Buffer.from('application/epub+zip')))
  for (const [i, entry] of entries.entries()) requireZip(entry.next === (entries[i + 1]?.offset ?? central))
  return entries
}

async function expand(data: Buffer, size: number, signal: AbortSignal): Promise<Buffer> {
  // Directory validation has already capped individual and aggregate sizes.
  const content = Buffer.alloc(size)
  const decoder = createInflateRaw({ chunkSize: 64 * 1024 })
  let offset = 0
  const cancel = () => decoder.destroy(new ImportError('CANCELLED'))
  signal.addEventListener('abort', cancel, { once: true })
  try {
    decoder.end(data)
    for await (const chunk of decoder) {
      requireZip(!signal.aborted, 'CANCELLED')
      requireZip(offset + chunk.length <= size, 'CONTENT_TOO_LARGE', 'resource')
      content.set(chunk, offset)
      offset += chunk.length
    }
    requireZip(offset === size && decoder.bytesWritten === data.length)
    return content
  } finally {
    signal.removeEventListener('abort', cancel)
    decoder.destroy()
  }
}

export type EpubArchive = ReadonlyMap<string, Buffer>

export async function readEpubArchive(source: ImportSource, signal: AbortSignal): Promise<EpubArchive> {
  requireZip(source.readChunks && Number.isSafeInteger(source.byteLength) && source.byteLength > 0, 'INVALID_REQUEST')
  requireZip(source.byteLength <= MAX_BOOK_BYTES, 'CONTENT_TOO_LARGE')
  requireZip(!signal.aborted, 'CANCELLED')
  const bytes = Buffer.alloc(source.byteLength)
  let offset = 0
  for await (const chunk of source.readChunks(signal)) {
    requireZip(!signal.aborted, 'CANCELLED')
    requireZip(offset + chunk.byteLength <= bytes.length)
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  requireZip(!signal.aborted, 'CANCELLED')
  requireZip(offset === bytes.length)
  try {
    const files = new Map<string, Buffer>()
    for (const entry of directory(bytes)) {
      requireZip(!signal.aborted, 'CANCELLED')
      const packed = bytes.subarray(entry.start, entry.end)
      const content = entry.method === 0 ? packed : await expand(packed, entry.size, signal)
      requireZip(!signal.aborted, 'CANCELLED')
      requireZip(content.length === entry.size && crc32(content) === entry.crc)
      if (!entry.directory) files.set(entry.name, content)
    }
    requireZip(!signal.aborted, 'CANCELLED')
    return files
  } catch (error) {
    requireZip(!signal.aborted, 'CANCELLED')
    if (error instanceof ImportError) throw error
    throw new ImportError('INVALID_CONTENT')
  }
}
