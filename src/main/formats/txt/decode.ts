import iconv from 'iconv-lite'
import type { SourceEncoding } from '../../../shared/models'
import { isProbablyReadableText, normalizeNewlines } from '../../../shared/text'
import { AppError } from '../../services/errors'

export interface DecodedText {
  text: string
  encoding: SourceEncoding
}

// Preserve the MVP decoding rules and public error behavior during adapter migration.
export function decodeText(buffer: Buffer): DecodedText {
  let utf8Text: string | null = null
  try {
    utf8Text = new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch {
    // Continue with GB18030 detection.
  }
  if (utf8Text !== null) {
    const withoutBom = utf8Text.replace(/^\uFEFF/, '')
    if (!isProbablyReadableText(withoutBom)) throw new AppError('DECODE_FAILED', '文件看起来不是可阅读的纯文本。')
    return { text: normalizeNewlines(withoutBom), encoding: 'utf-8' }
  }
  const gbText = iconv.decode(buffer, 'gb18030')
  const roundTrip = iconv.encode(gbText, 'gb18030')
  if (!roundTrip.equals(buffer) || gbText.includes('\uFFFD') || !isProbablyReadableText(gbText)) {
    throw new AppError('DECODE_FAILED', '无法识别文本编码，请使用 UTF-8 或 GB18030 文件。')
  }
  return { text: normalizeNewlines(gbText), encoding: 'gb18030' }
}
