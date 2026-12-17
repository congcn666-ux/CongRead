import { createReadStream } from 'node:fs'
import iconv from 'iconv-lite'
import type { SourceEncoding } from '../../../shared/models'
import { MAX_BOOK_BYTES } from '../../../shared/models'
import { ImportError } from '../../services/import/errors'
import { MAX_IMPORT_HEADER_BYTES, type ImportSource } from '../contracts'
import { assertTxtHeader } from './probe'

/** Internal retry marker: a valid UTF-8 file with unreadable controls must not fall back to GB18030. */
export class Utf8DecodeMismatch extends Error {}

export function checkTxtAbort(signal: AbortSignal): void {
  if (signal.aborted) throw new ImportError('CANCELLED')
}

export interface TxtStreamHooks {
  readonly onRawChunk?: (chunk: Uint8Array, completedBytes: number) => void | Promise<void>
}

async function* sourceChunks(source: ImportSource, signal: AbortSignal): AsyncIterable<Uint8Array> {
  let completed = 0, headerLength = 0
  const header = Buffer.alloc(Math.min(source.byteLength, MAX_IMPORT_HEADER_BYTES))
  try {
    checkTxtAbort(signal)
    const stream = source.readChunks?.(signal) ?? createReadStream(source.filePath, { highWaterMark: 64 * 1024, signal })
    for await (const chunk of stream as AsyncIterable<Uint8Array>) {
      checkTxtAbort(signal)
      if (!(chunk instanceof Uint8Array) || chunk.length > 64 * 1024) throw new ImportError('INVALID_REQUEST')
      completed += chunk.byteLength
      if (completed > MAX_BOOK_BYTES) throw new ImportError('CONTENT_TOO_LARGE')
      if (completed > source.byteLength) throw new ImportError('FILE_NOT_READABLE')
      if (headerLength < header.length) {
        const count = Math.min(chunk.length, header.length - headerLength)
        header.set(chunk.subarray(0, count), headerLength); headerLength += count
        if (headerLength === header.length) assertTxtHeader(header, source.byteLength)
      }
      yield chunk
    }
    if (completed !== source.byteLength) throw new ImportError('FILE_NOT_READABLE')
  } catch (error) {
    checkTxtAbort(signal)
    if (error instanceof ImportError) throw error
    throw new ImportError('FILE_NOT_READABLE', { cause: error })
  }
}

/** Bounded decoding, exact GB18030 round-trip validation and the MVP BOM/newline policy. */
export async function* readCanonicalTxt(
  source: ImportSource, encoding: SourceEncoding, signal: AbortSignal, hooks: TxtStreamHooks = {},
): AsyncIterable<string> {
  const utf8 = new TextDecoder('utf-8', { fatal: true })
  let pendingBytes = Buffer.alloc(0), firstText = true, pendingCR = false
  let decodedLength = 0, controls = 0, readable = false, completed = 0
  const normalize = (decoded: string): string => {
    if (firstText && decoded.length > 0) {
      firstText = false
      if (encoding === 'utf-8') decoded = decoded.replace(/^\uFEFF/, '')
    }
    if (decoded.includes('\0') || (encoding !== 'utf-8' && decoded.includes('\uFFFD'))) {
      throw new ImportError('DECODE_FAILED')
    }
    decodedLength += decoded.length
    if (decoded.trim()) readable = true
    for (let index = 0; index < decoded.length; index += 1) {
      const code = decoded.charCodeAt(index)
      if (code < 32 && code !== 9 && code !== 10 && code !== 13) controls += 1
    }
    if (pendingCR) decoded = `\r${decoded}`
    pendingCR = decoded.endsWith('\r')
    if (pendingCR) decoded = decoded.slice(0, -1)
    return decoded.replace(/\r\n?/g, '\n')
  }
  const decodeUtf8 = (chunk?: Uint8Array): string => {
    try { return utf8.decode(chunk, { stream: chunk !== undefined }) } catch { throw new Utf8DecodeMismatch() }
  }
  const decodeLegacy = (chunk?: Uint8Array): string => {
    if (chunk === undefined) {
      if (pendingBytes.length !== 0) throw new ImportError('DECODE_FAILED')
      return ''
    }
    const input = Buffer.concat([pendingBytes, chunk])
    let end = 0
    while (end < input.length) {
      const lead = input[end]!
      if (lead >= 0x81 && lead <= 0xfe) {
        if (end + 1 >= input.length) break
        const second = input[end + 1]!, width = encoding === 'gb18030' && second >= 0x30 && second <= 0x39 ? 4 : 2
        if (end + width > input.length) break
        end += width
      } else end += 1
    }
    // Decode only complete character boundaries. iconv-lite's incremental DBCS decoder can
    // truncate a supplementary character when a one-byte chunk completes a four-byte sequence.
    const complete = input.subarray(0, end), decoded = iconv.decode(complete, encoding)
    // BIG5 has duplicate code points whose canonical encoding differs from the input.
    if (encoding === 'gb18030' && !iconv.encode(decoded, encoding).equals(complete)) throw new ImportError('DECODE_FAILED')
    // At most three bytes of an incomplete four-byte character may span chunks.
    pendingBytes = Buffer.from(input.subarray(end))
    if (pendingBytes.length > 3) throw new ImportError('DECODE_FAILED')
    return decoded
  }
  for await (const chunk of sourceChunks(source, signal)) {
    completed += chunk.byteLength
    await hooks.onRawChunk?.(chunk, completed)
    checkTxtAbort(signal)
    const text = normalize(encoding === 'utf-8' ? decodeUtf8(chunk) : decodeLegacy(chunk))
    if (text) yield text
  }
  const tail = normalize(encoding === 'utf-8' ? decodeUtf8() : decodeLegacy())
  if (tail) yield tail
  if (pendingCR) yield '\n'
  checkTxtAbort(signal)
  if (controls / Math.max(1, decodedLength) >= 0.01) throw new ImportError('DECODE_FAILED')
  if (!readable) throw new ImportError('EMPTY_FILE')
}
