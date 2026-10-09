import { isProbablyReadableText } from '../../../shared/text'
import { ImportError } from '../../services/import/errors'
import { MAX_IMPORT_HEADER_BYTES } from '../contracts'

// A positive TXT result is a bounded text check, not a promise that the entire file decodes.
// These strong signatures reserve binary/container formats, including recognisable truncated headers.
const BINARY_SIGNATURES = [
  { bytes: Buffer.from('%PDF-'), minimum: 4 },
  { bytes: Buffer.from([0x50, 0x4b, 0x03, 0x04]), minimum: 3 },
  { bytes: Buffer.from([0x50, 0x4b, 0x05, 0x06]), minimum: 3 },
  { bytes: Buffer.from([0x50, 0x4b, 0x07, 0x08]), minimum: 3 },
  { bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), minimum: 4 },
  { bytes: Buffer.from([0xff, 0xd8, 0xff]), minimum: 2 },
  { bytes: Buffer.from('GIF87a'), minimum: 5 },
  { bytes: Buffer.from('GIF89a'), minimum: 5 },
  { bytes: Buffer.from([0x1f, 0x8b, 0x08]), minimum: 2 },
  { bytes: Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), minimum: 4 },
  { bytes: Buffer.from([0x7f, 0x45, 0x4c, 0x46]), minimum: 2 },
  { bytes: Buffer.from([0xff, 0xfe]), minimum: 2 },
  { bytes: Buffer.from([0xfe, 0xff]), minimum: 2 },
] as const

export function assertTxtHeader(header: Uint8Array, byteLength: number): void {
  if (!(header instanceof Uint8Array) || !Number.isSafeInteger(byteLength) || byteLength < 0 ||
    header.byteLength !== Math.min(byteLength, MAX_IMPORT_HEADER_BYTES)) throw new ImportError('INVALID_REQUEST')
  if (byteLength === 0) throw new ImportError('EMPTY_FILE')
  const bytes = Buffer.from(header.buffer, header.byteOffset, header.byteLength)
  const complete = bytes.length === byteLength
  for (const signature of BINARY_SIGNATURES) {
    const length = Math.min(bytes.length, signature.bytes.length)
    if (length >= signature.minimum && bytes.subarray(0, length).equals(signature.bytes.subarray(0, length))) {
      throw new ImportError('INVALID_CONTENT')
    }
  }
  // An incomplete BOM is not GB18030 prose. Only reject at EOF, not at a sampled boundary.
  const utf8Bom = Buffer.from([0xef, 0xbb, 0xbf])
  if (complete && bytes.length < utf8Bom.length && bytes.equals(utf8Bom.subarray(0, bytes.length))) {
    throw new ImportError('DECODE_FAILED')
  }
  for (const encoding of ['utf-8', 'gb18030'] as const) {
    try {
      // A sampled prefix can end in the middle of a valid 2/3/4-byte character.
      const text = new TextDecoder(encoding, { fatal: true }).decode(bytes, { stream: !complete }).replace(/^\uFEFF/, '')
      if ((encoding === 'gb18030' && text.includes('\uFFFD')) || !isProbablyReadableText(text)) continue
      if (complete && !text.trim()) throw new ImportError('EMPTY_FILE')
      return
    } catch (error) {
      if (error instanceof ImportError) throw error
    }
  }
  throw new ImportError('DECODE_FAILED')
}
