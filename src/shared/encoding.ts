import type { Book, SourceEncoding } from './models'
import type { TxtLocator } from './locator'

export interface EncodingAnchor {
  id: string
  kind: 'progress' | 'bookmark' | 'highlight' | 'underline' | 'note'
  start: TxtLocator
  end: TxtLocator | null
  orphaned: boolean
}

export interface EncodingMatch {
  id: string
  kind: EncodingAnchor['kind']
  status: 'found' | 'ambiguous' | 'missing'
  confidence: number
  start: number | null
  end: number | null
}

export interface EncodingImpact {
  found: number
  ambiguous: number
  missing: number
  lowConfidence: number
  progress: 'unchanged' | 'relocated' | 'uncertain' | 'reset'
}

export type EncodingSwitchResult =
  | { state: 'confirmation', impact: EncodingImpact, revision: string }
  | { state: 'applied', impact: EncodingImpact, book: Book }

export const MAX_PREVIEW_UNITS = 4096
export type EncodingSourceState = 'available' | 'missing' | 'mismatch' | 'invalid'
export type EncodingPreview =
  | { state: 'available', encoding: SourceEncoding, text: string, truncated: boolean }
  | { state: Exclude<EncodingSourceState, 'available'> }
