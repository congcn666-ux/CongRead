import type { SourceEncoding } from './models'

export const MAX_PREVIEW_UNITS = 4096
export type EncodingSourceState = 'available' | 'missing' | 'mismatch' | 'invalid'
export type EncodingPreview =
  | { state: 'available', encoding: SourceEncoding, text: string, truncated: boolean }
  | { state: Exclude<EncodingSourceState, 'available'> }
