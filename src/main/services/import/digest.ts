import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import path from 'node:path'
import type { SourceEncoding } from '../../../shared/models'
import { MAX_BOOK_BYTES, MAX_CANONICAL_TEXT_BYTES, MAX_CANONICAL_TEXT_UNITS } from '../../../shared/models'
import type { ImportSource } from '../../formats/contracts'
import { checkTxtAbort, readCanonicalTxt, Utf8DecodeMismatch, type TxtStreamHooks } from '../../formats/txt/stream'
import { ImportError } from './errors'

export interface TxtContentDigest {
  readonly contentHash: string
  readonly contentLength: number
  readonly sourceEncoding: SourceEncoding
}

/** Hash canonical text before parsing/staging so renamed or re-encoded duplicates do no write work. */
export async function digestTxtSource(
  source: ImportSource, signal: AbortSignal, hooks: TxtStreamHooks = {},
): Promise<TxtContentDigest> {
  if (!source || !Number.isSafeInteger(source.byteLength) || source.byteLength < 0) throw new ImportError('INVALID_REQUEST')
  if (source.byteLength === 0) throw new ImportError('EMPTY_FILE')
  if (source.byteLength > MAX_BOOK_BYTES) throw new ImportError('CONTENT_TOO_LARGE')
  for (const encoding of ['utf-8', 'gb18030'] as const) {
    const hash = createHash('sha256')
    let contentLength = 0
    try {
      for await (const text of readCanonicalTxt(source, encoding, signal, hooks)) {
        hash.update(text, 'utf8'); contentLength += text.length
        if (contentLength > MAX_CANONICAL_TEXT_UNITS) throw new ImportError('CONTENT_TOO_LARGE', { limit: 'resource' })
      }
      return Object.freeze({ contentHash: hash.digest('hex'), contentLength, sourceEncoding: encoding })
    } catch (error) {
      checkTxtAbort(signal)
      if (error instanceof Utf8DecodeMismatch && encoding === 'utf-8') continue
      throw error
    }
  }
  throw new ImportError('DECODE_FAILED')
}

/** Verify the produced canonical copy without readFile(), whole-file strings or byte accumulation. */
export async function digestCanonicalFile(filePath: string, signal: AbortSignal): Promise<Omit<TxtContentDigest, 'sourceEncoding'>> {
  if (!path.isAbsolute(filePath)) throw new ImportError('INVALID_REQUEST')
  const hash = createHash('sha256'), decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  let contentLength = 0, byteLength = 0
  try {
    checkTxtAbort(signal)
    // Canonical GB18030 may expand to four UTF-8 bytes per input byte, but remains bounded.
    for await (const chunk of createReadStream(filePath, { highWaterMark: 64 * 1024, signal })) {
      checkTxtAbort(signal)
      byteLength += chunk.length
      if (byteLength > MAX_CANONICAL_TEXT_BYTES) throw new ImportError('CONTENT_TOO_LARGE', { limit: 'resource' })
      hash.update(chunk); contentLength += decoder.decode(chunk, { stream: true }).length
      if (contentLength > MAX_CANONICAL_TEXT_UNITS) throw new ImportError('CONTENT_TOO_LARGE', { limit: 'resource' })
    }
    contentLength += decoder.decode().length
    if (contentLength > MAX_CANONICAL_TEXT_UNITS) throw new ImportError('CONTENT_TOO_LARGE', { limit: 'resource' })
    checkTxtAbort(signal)
    return Object.freeze({ contentHash: hash.digest('hex'), contentLength })
  } catch (error) {
    checkTxtAbort(signal)
    if (error instanceof ImportError) throw error
    throw new ImportError('STORAGE_FAILED', { cause: error })
  }
}
