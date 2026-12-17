import {
  DEFAULT_READER_TYPOGRAPHY,
  normalizeReaderTypography,
  type ReaderTypography,
} from '../../../shared/reader-typography'

type TypographyField = keyof ReaderTypography
export type TypographyDraft = Partial<Record<TypographyField, string>>

const fields = Object.keys(DEFAULT_READER_TYPOGRAPHY) as TypographyField[]

export function defaultTypographyDraft(): TypographyDraft {
  return Object.fromEntries(fields.map((field) => [field, String(DEFAULT_READER_TYPOGRAPHY[field] ?? '')]))
}

export function resolveTypographyDraft(saved: ReaderTypography, draft: TypographyDraft) {
  const candidate = Object.fromEntries(fields.map((field) => {
    const value = draft[field]
    if (value === undefined) return [field, saved[field]]
    if (field === 'fontFamily') return [field, value === '' ? null : value]
    if (field === 'textAlign') return [field, value]
    return [field, value.trim() === '' ? NaN : Number(value)]
  }))
  const normalized = normalizeReaderTypography(candidate)
  const invalid = fields.filter((field) => candidate[field] !== normalized[field])
  const changes: Partial<ReaderTypography> = Object.fromEntries(fields
    .filter((field) => !invalid.includes(field) && normalized[field] !== saved[field])
    .map((field) => [field, normalized[field]]))
  return { invalid, changes }
}
